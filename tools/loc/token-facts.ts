import { SyntaxKind } from "typescript/unstable/ast";
import { computeLineStarts, createScanner } from "typescript/unstable/ast/scanner";

interface TokenFacts {
  literals: Set<string>;
  calls: Set<string>;
  worstFunction: { lines: number; name: string };
  functionCount: number;
  spans: { name: string; start: number; end: number }[];
}

const LITERAL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
]);

function lineOf(lineStarts: number[], pos: number): number {
  let [lo, hi] = [0, lineStarts.length - 1];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export function scanTokens(text: string): TokenFacts {
  const scanner = createScanner(true, undefined, text);
  const lineStarts = computeLineStarts(text);
  const literals = new Set<string>();
  const calls = new Set<string>();
  const spans: { name: string; start: number; end: number }[] = [];
  const open: { startLine: number; depth: number; name: string }[] = [];
  const templateStack: number[] = [];
  let worst = { lines: 0, name: "" };
  let [functionCount, braceDepth, parenDepth, lastEnd] = [0, 0, 0, -1];
  let [prevKind, prevPrevKind] = [SyntaxKind.Unknown, SyntaxKind.Unknown];
  let [prevIdentifier, lastNamedIdentifier] = ["", "<anonymous>"];
  let pending: { startLine: number; parenDepth: number; name: string } | null = null;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    const end = scanner.getTokenEnd();
    if (end === lastEnd) {
      scanner.resetTokenState(end + 1);
      continue;
    }
    lastEnd = end;
    if (kind === SyntaxKind.TemplateHead) templateStack.push(braceDepth);
    if (
      kind === SyntaxKind.CloseBraceToken &&
      templateStack.length > 0 &&
      braceDepth === templateStack.at(-1)
    ) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateTail) templateStack.pop();
    }
    if (LITERAL_KINDS.has(kind)) literals.add(scanner.getTokenValue());
    if (kind === SyntaxKind.Identifier) {
      prevIdentifier = scanner.getTokenText();
      lastNamedIdentifier = prevIdentifier;
      if (pending && prevKind === SyntaxKind.FunctionKeyword) pending.name = prevIdentifier;
    }
    if (kind === SyntaxKind.OpenParenToken) {
      if (prevKind === SyntaxKind.Identifier && prevPrevKind !== SyntaxKind.FunctionKeyword) {
        calls.add(prevIdentifier);
      }
      parenDepth += 1;
    } else if (kind === SyntaxKind.CloseParenToken) {
      parenDepth -= 1;
    }
    if (kind === SyntaxKind.FunctionKeyword || kind === SyntaxKind.EqualsGreaterThanToken) {
      pending = {
        startLine: lineOf(lineStarts, scanner.getTokenStart()),
        parenDepth,
        name: lastNamedIdentifier,
      };
    } else if (
      pending &&
      kind !== SyntaxKind.OpenBraceToken &&
      prevKind === SyntaxKind.EqualsGreaterThanToken
    ) {
      pending = null;
    }
    if (kind === SyntaxKind.OpenBraceToken) {
      braceDepth += 1;
      if (pending?.parenDepth === parenDepth) {
        open.push({ startLine: pending.startLine, depth: braceDepth, name: pending.name });
        pending = null;
      }
    } else if (kind === SyntaxKind.CloseBraceToken) {
      const top = open.at(-1);
      if (top?.depth === braceDepth) {
        open.pop();
        functionCount += 1;
        const endLine = lineOf(lineStarts, scanner.getTokenStart());
        spans.push({ name: top.name, start: top.startLine, end: endLine });
        const lines = endLine - top.startLine + 1;
        if (lines > worst.lines) worst = { lines, name: `${top.name}@${top.startLine}` };
      }
      braceDepth -= 1;
    }
    [prevPrevKind, prevKind] = [prevKind, kind];
  }
  return { literals, calls, worstFunction: worst, functionCount, spans };
}
