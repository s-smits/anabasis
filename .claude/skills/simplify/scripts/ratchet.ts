#!/usr/bin/env bun
import ts from "typescript5";
import { type CommandArgs, CommandFailure, runCommand, SKILL_REPO } from "#skills/main/cli.ts";
import { existsSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isRecord, isString } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import {
  COMMENT_RATCHET_FILE,
  formatCommentRatchet,
  isExemptComment,
  isRuleSourcePath,
  readCommentRatchet,
} from "#tools/oxlint/comment-ratchet.ts";
import { lines } from "#tools/runtime/gate.ts";

const USAGE = `usage: ratchet.ts [--list <prefix>] [--strip <prefix> [--yes]] [--write] [--init]

Counts non-exempt comments and sheddable whole comment lines across tracked non-vendor TS/JS files.
  --list <prefix>          Print every non-exempt comment under <prefix> for categorisation.
  --strip <prefix> [--yes] Remove non-exempt comments under <prefix> (dry-run without --yes; tightens ratchet with --yes).
  --write                  Tighten tools/oxlint/comment-ratchet.tsv (refuses ceiling increases).
  --init                   Write tools/oxlint/comment-ratchet.tsv from current counts (initial setup).`;

const SOURCE_FILE = /\.[cm]?[jt]sx?$/u;
const IGNORED_ROOTS = ["vendor/", "campaigns/", "domains/", "tmp/"] as const;

function oxlintCommentDisabled(): readonly Bun.Glob[] {
  const configPath = join(SKILL_REPO, ".oxlintrc.json");
  if (!existsSync(configPath)) return [];
  const config = asRecord(capturedJsonParse(readFileSync(configPath, "utf8")));
  const overrides = Array.isArray(config?.overrides) ? config.overrides.filter(isRecord) : [];
  return overrides.flatMap((entry) => {
    const rules = asRecord(entry.rules);
    if (rules?.["ana/no-comments"] !== "off" || !Array.isArray(entry.files)) return [];
    return entry.files.filter(isString).map((pattern) => new Bun.Glob(pattern));
  });
}

interface CommentSpan {
  readonly pos: number;
  readonly end: number;
  readonly kind: ts.SyntaxKind;
  readonly insideEmptyCatch: boolean;
  readonly insideEmptyJsx: boolean;
}

interface NonExemptComment {
  readonly pos: number;
  readonly end: number;
  readonly line: number;
  readonly endLine: number;
  readonly text: string;
  readonly insideEmptyJsx: boolean;
}

interface FileAudit {
  readonly path: string;
  readonly totalLines: number;
  readonly nonExempt: readonly NonExemptComment[];
  readonly exemptCount: number;
  readonly shedLines: number;
}

function collectComments(path: string, text: string): CommentSpan[] {
  const scriptKind = path.endsWith(".tsx") || path.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind);
  const emptyCatches: { readonly start: number; readonly end: number }[] = [];
  const emptyJsx: { readonly start: number; readonly end: number }[] = [];
  const seen = new Set<string>();
  const raw: { readonly pos: number; readonly end: number; readonly kind: ts.SyntaxKind }[] = [];

  const recordRanges = (ranges: readonly ts.CommentRange[] | undefined) => {
    if (ranges === undefined) return;
    for (const range of ranges) {
      const key = `${String(range.pos)}:${String(range.end)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      raw.push({ pos: range.pos, end: range.end, kind: range.kind });
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      emptyCatches.push({ start: node.block.getStart(sourceFile), end: node.block.getEnd() });
    }
    if (ts.isJsxExpression(node) && node.expression === undefined) {
      emptyJsx.push({ start: node.getStart(sourceFile), end: node.getEnd() });
    }
    recordRanges(ts.getLeadingCommentRanges(text, node.pos));
    recordRanges(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(sourceFile)) visit(child);
  };

  visit(sourceFile);
  return raw
    .toSorted((left, right) => left.pos - right.pos)
    .map((span) => ({
      ...span,
      insideEmptyCatch: emptyCatches.some((range) => span.pos >= range.start && span.end <= range.end),
      insideEmptyJsx: emptyJsx.some((range) => span.pos >= range.start && span.end <= range.end),
    }));
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.codePointAt(index) === 10) line += 1;
  }
  return line;
}

function auditFile(path: string): FileAudit {
  const text = readFileSync(join(SKILL_REPO, path), "utf8");
  const fileRole = isRuleSourcePath(path) ? "rule" : "other";
  const nonExempt: NonExemptComment[] = [];
  const wholeLines = new Set<number>();
  let exemptCount = 0;

  for (const span of collectComments(path, text)) {
    const raw = text.slice(span.pos, span.end);
    const isShebang = raw.startsWith("#!");
    const value = isShebang
      ? raw.slice(2)
      : span.kind === ts.SyntaxKind.SingleLineCommentTrivia
        ? raw.slice(2)
        : raw.slice(2, -2);
    const placement = isShebang ? "shebang" : span.insideEmptyCatch ? "empty-catch" : "normal";
    if (isExemptComment({ value, placement, fileRole })) {
      exemptCount += 1;
      continue;
    }
    const line = lineNumberAt(text, span.pos);
    const endLine = lineNumberAt(text, span.end);
    nonExempt.push({
      pos: span.pos,
      end: span.end,
      line,
      endLine,
      text: raw.replaceAll(/\s*\n\s*\*?\s*/gu, " ").trim(),
      insideEmptyJsx: span.insideEmptyJsx,
    });

    const lineStart = text.lastIndexOf("\n", span.pos - 1) + 1;
    const before = text.slice(lineStart, span.pos).trim();
    const nextNewline = text.indexOf("\n", span.end);
    const after = text.slice(span.end, nextNewline === -1 ? text.length : nextNewline).trim();
    for (let current = line; current <= endLine; current += 1) {
      if (current === line && before !== "") continue;
      if (current === endLine && after !== "") continue;
      wholeLines.add(current);
    }
  }

  return { path, totalLines: text.split("\n").length, nonExempt, exemptCount, shedLines: wholeLines.size };
}

function printSummary(audits: readonly FileAudit[]): void {
  const roots = new Map<
    string,
    { files: number; totalLines: number; nonExempt: number; exempt: number; shedLines: number }
  >();
  for (const audit of audits) {
    const root = audit.path.includes("/") ? (audit.path.split("/")[0] ?? "(root)") : "(root)";
    const bucket = roots.get(root) ?? { files: 0, totalLines: 0, nonExempt: 0, exempt: 0, shedLines: 0 };
    bucket.files += 1;
    bucket.totalLines += audit.totalLines;
    bucket.nonExempt += audit.nonExempt.length;
    bucket.exempt += audit.exemptCount;
    bucket.shedLines += audit.shedLines;
    roots.set(root, bucket);
  }
  console.log("root\tfiles\ttotalLines\tnonExempt\texempt\tshedLines");
  let totals = { files: 0, totalLines: 0, nonExempt: 0, exempt: 0, shedLines: 0 };
  for (const [root, bucket] of [...roots.entries()].toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    console.log(
      `${root}\t${String(bucket.files)}\t${String(bucket.totalLines)}\t${String(bucket.nonExempt)}\t${String(bucket.exempt)}\t${String(bucket.shedLines)}`,
    );
    totals = {
      files: totals.files + bucket.files,
      totalLines: totals.totalLines + bucket.totalLines,
      nonExempt: totals.nonExempt + bucket.nonExempt,
      exempt: totals.exempt + bucket.exempt,
      shedLines: totals.shedLines + bucket.shedLines,
    };
  }
  console.log(
    `TOTAL\t${String(totals.files)}\t${String(totals.totalLines)}\t${String(totals.nonExempt)}\t${String(totals.exempt)}\t${String(totals.shedLines)}`,
  );
}

function writeRatchet(audits: readonly FileAudit[], mode: "init" | "tighten"): void {
  const ratchetPath = join(SKILL_REPO, COMMENT_RATCHET_FILE);
  const previous = existsSync(ratchetPath)
    ? readCommentRatchet(readFileSync(ratchetPath, "utf8")).entries
    : new Map<string, number>();
  const next = new Map<string, number>();
  const raised: string[] = [];
  for (const audit of audits) {
    const actual = audit.nonExempt.length;
    if (actual > 0) next.set(audit.path, actual);
    if (mode === "tighten") {
      const ceiling = previous.get(audit.path) ?? 0;
      if (actual > ceiling) {
        raised.push(`${audit.path}: ${String(actual)} > ${String(ceiling)}`);
      }
    }
  }
  if (raised.length > 0) {
    throw new CommandFailure(`ratchet refuses ceiling increases:\n${raised.join("\n")}`);
  }
  writeFileSync(ratchetPath, formatCommentRatchet(next));
  console.log(`wrote ${COMMENT_RATCHET_FILE}: ${String(next.size)} ratcheted files`);
}

function stripNonExempt(text: string, comments: readonly NonExemptComment[]): string {
  let out = text;
  for (const { pos: rawPos, end: rawEnd, insideEmptyJsx } of comments.toReversed()) {
    const wrapped =
      insideEmptyJsx &&
      out.slice(0, rawPos).trimEnd().endsWith("{") &&
      out.slice(rawEnd).trimStart().startsWith("}");
    const pos = wrapped ? out.lastIndexOf("{", rawPos - 1) : rawPos;
    const end = wrapped ? out.indexOf("}", rawEnd) + 1 : rawEnd;
    const lineStart = out.lastIndexOf("\n", pos - 1) + 1;
    const before = out.slice(lineStart, pos);
    const nextNewline = out.indexOf("\n", end);
    const lineEnd = nextNewline === -1 ? out.length : nextNewline;
    const after = out.slice(end, lineEnd);
    if (before.trim() === "" && after.trim() === "") {
      const cutEnd = nextNewline === -1 ? out.length : nextNewline + 1;
      out = out.slice(0, lineStart) + out.slice(cutEnd);
    } else if (after.trim() === "") {
      out = out.slice(0, pos).trimEnd() + out.slice(lineEnd);
    } else {
      const space =
        !wrapped && pos > 0 && !/\s/u.test(out[pos - 1] ?? "") && !/\s/u.test(out[end] ?? "") ? " " : "";
      out = out.slice(0, pos) + space + out.slice(end);
    }
  }
  return out.replace(/^\n+/u, "").replaceAll(/\n{3,}/gu, "\n\n");
}

function stripPrefix(files: readonly string[], prefix: string, apply: boolean): void {
  const targets = files.filter((path) => path.startsWith(prefix));
  let touched = 0;
  let removed = 0;
  for (const path of targets) {
    const audit = auditFile(path);
    if (audit.nonExempt.length === 0) continue;
    touched += 1;
    removed += audit.nonExempt.length;
    if (apply) {
      const full = join(SKILL_REPO, path);
      writeFileSync(full, stripNonExempt(readFileSync(full, "utf8"), audit.nonExempt));
    }
    console.log(`${apply ? "stripped" : "would strip"}\t${String(audit.nonExempt.length)}\t${path}`);
  }
  console.log(
    `${apply ? "stripped" : "dry-run"}: ${String(removed)} non-exempt comment(s) across ${String(touched)} file(s) under ${prefix}`,
  );
  if (apply && touched > 0) writeRatchet(files.map(auditFile), "tighten");
}

if (import.meta.main) {
  await runCommand(
    {
      name: "ratchet",
      usage: USAGE,
      options: { list: "text", strip: "text", yes: "flag", write: "flag", init: "flag" },
    },
    (args: CommandArgs) => {
      const prefix = args.value("list");
      const strip = args.value("strip");
      const disabled = oxlintCommentDisabled();
      const files = lines(gitText(SKILL_REPO, "ls-files"))
        .filter((path) => SOURCE_FILE.test(path) && !IGNORED_ROOTS.some((root) => path.startsWith(root)))
        .filter((path) => !disabled.some((glob) => glob.match(path)))
        .filter((path) => existsSync(join(SKILL_REPO, path)))
        .toSorted();
      if (strip !== null) {
        stripPrefix(files, strip, args.flag("yes"));
        return;
      }
      const selected = prefix === null ? files : files.filter((path) => path.startsWith(prefix));
      const audits = selected.map(auditFile);

      if (prefix !== null) {
        for (const audit of audits) {
          for (const item of audit.nonExempt) {
            console.log(`${audit.path}:${String(item.line)}-${String(item.endLine)}\t${item.text}`);
          }
        }
        return;
      }
      if (args.flag("write") || args.flag("init")) {
        writeRatchet(audits, args.flag("init") ? "init" : "tighten");
        return;
      }
      printSummary(audits);
    },
  );
}
