// no fix
import { defineRule } from "@oxlint/plugins";
import { relative, resolve } from "#src/meta/path.ts";
import { isExemptComment, isRuleSourcePath, SAFETY_MARKER } from "#tools/oxlint/comment-markers.ts";
import type { RuleExample } from "#tools/oxlint/rule-examples.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

export const noCommentsRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Ban prose comments outside machine-enforced markers, allowing substantive SAFETY invariants and formal verifier tags.",
      examples: [
        {
          before: "// Compute the total score.\nexport const total = (a: number, b: number) => a + b;",
          after: "export const total = (a: number, b: number) => a + b;",
        },
        {
          before: "// SAFETY: as above.\nexport const total = (a: number, b: number) => a + b;",
          after:
            "// SAFETY: finite inputs stay within IEEE 754 safe integer bounds.\nexport const total = (a: number, b: number) => a + b;",
        },
        {
          before:
            "// Try to parse.\nexport const read = (text: string) => { try { return decodeURI(text); } catch { /* not encoded */ } return null; };",
          after:
            "export const read = (text: string) => { try { return decodeURI(text); } catch { /* not encoded */ } return null; };",
        },
      ] satisfies RuleExample[],
    },
    messages: {
      bannedComment:
        "Prose comments are banned in this file. Delete tautologies and stale notes, use `// SAFETY: <invariant>` for provable invariants, or move real decisions into docs/adr/.",
      weakSafety:
        "This `SAFETY:` comment must state a checkable invariant in at least three words (not `as above`).",
    },
  },
  createOnce(context) {
    const emptyCatchRanges: { readonly start: number; readonly end: number }[] = [];
    return {
      before: () => {
        emptyCatchRanges.length = 0;
        return true;
      },
      CatchClause(node) {
        if (node.body.body.length === 0) {
          emptyCatchRanges.push({ start: node.body.start, end: node.body.end });
        }
      },
      "Program:exit"() {
        const candidate = relative(REPO_ROOT, resolve(context.filename)).replaceAll("\\", "/");
        const fileRole = isRuleSourcePath(candidate) ? "rule" : "other";
        for (const comment of context.sourceCode.getAllComments()) {
          const empty = emptyCatchRanges.some((r) => comment.start >= r.start && comment.end <= r.end);
          const placement = comment.type === "Shebang" ? "shebang" : empty ? "empty-catch" : "normal";
          if (isExemptComment({ value: comment.value, placement, fileRole })) continue;
          const messageId = SAFETY_MARKER.test(comment.value) ? "weakSafety" : "bannedComment";
          context.report({ node: comment, messageId });
        }
      },
    };
  },
});
