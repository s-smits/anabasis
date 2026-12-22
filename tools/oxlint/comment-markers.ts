export const SAFETY_MARKER = /(?:^|\n)[ \t]*\*?[ \t]*SAFETY\s*:\s*\S/u;
const SAFETY_TEXT = /(?:^|\n)[ \t]*\*?[ \t]*SAFETY\s*:\s*(?<reason>.+?)\s*$/su;
const VACUOUS_SAFETY = /^(?:as\s+above|see\s+above|same(?:\s+as\s+above)?|ditto)\.?$/iu;
const DIRECTIVE_PREFIX = /^\s*(?:oxlint-disable|eslint-disable|biome-ignore|@ts-)/u;
const VERIFIER_TAG =
  /^\s*\*?[ \t]*@(?:invariant|eventually|alwaysEventually|eventuallyAlways|constraint|actionConstraint|always|leadsTo|view|refines|fair|strongFair|symmetric)\b/u;
const RULE_SOURCE_PATH = /^tools\/oxlint\/[^/]+\/rules\/[^/]+\.ts$/u;
const NO_FIX_NOTE = /\bno fix\b/iu;
const MIN_SAFETY_WORDS = 3;

interface CommentMeta {
  readonly value: string;
  readonly placement: "shebang" | "empty-catch" | "normal";
  readonly fileRole: "rule" | "other";
}

export const isRuleSourcePath = (relativePath: string): boolean => RULE_SOURCE_PATH.test(relativePath);

export const hasMinWords = (text: string, minimum = MIN_SAFETY_WORDS): boolean =>
  text
    .trim()
    .split(/\s+/u)
    .filter((token) => /[\p{L}\p{N}]/u.test(token)).length >= minimum;

export function isSubstantiveSafetyComment(value: string): boolean {
  const reason = SAFETY_TEXT.exec(value)?.groups?.reason?.replaceAll(/\s+/gu, " ").trim() ?? "";
  if (reason === "" || VACUOUS_SAFETY.test(reason)) return false;
  return hasMinWords(reason, MIN_SAFETY_WORDS);
}

export const isExemptComment = ({ value, placement, fileRole }: CommentMeta): boolean =>
  placement !== "normal" ||
  isSubstantiveSafetyComment(value) ||
  VERIFIER_TAG.test(value) ||
  DIRECTIVE_PREFIX.test(value) ||
  (fileRole === "rule" && NO_FIX_NOTE.test(value));
