import { eslintCompatPlugin } from "@oxlint/plugins";

import { noCommentsRule } from "./rules/no-comments.ts";
import { noHandReadArgvRule } from "./rules/no-hand-read-argv.ts";
import { noHandRolledErrorRenderRule } from "./rules/no-hand-rolled-error-render.ts";
import { noHandRolledSleepRule } from "./rules/no-hand-rolled-sleep.ts";
import { noHandSpelledGitRule } from "./rules/no-hand-spelled-git.ts";
import { noInlineSlopAnswerRule } from "./rules/no-inline-slop-answer.ts";
import { noLifetimeOutsideOwnerRule } from "./rules/no-lifetime-outside-owner.ts";
import { noReactEffectRule } from "./rules/no-react-effect.ts";
import { noSideEffectInPredicateRule } from "./rules/no-side-effect-in-predicate.ts";
import { noTransposedArgumentRule } from "./rules/no-transposed-argument.ts";
import { noUnprovenUnknownParameterRule } from "./rules/no-unproven-unknown-parameter.ts";
import { requireCapturedJsonRuntimeRule } from "./rules/require-captured-json-runtime.ts";
import { requireMetaRuntimeImportRule } from "./rules/require-meta-runtime-import.ts";

/**
 * Repository-owned custom lint rules (`ana/*`), registered at `error` in `.oxlintrc.json` and
 * enforced under `bun run lint -- --strict` or `ANA_LINT_STRICT=1`; `vendor` is ignored there.
 * Cross-file structural scans run in `bun run simplify` (`tools/oxlint/simplify-census.ts`).
 */
const anaPlugin = eslintCompatPlugin({
  meta: { name: "ana" },
  rules: {
    "no-comments": noCommentsRule,
    "no-hand-read-argv": noHandReadArgvRule,
    "no-hand-rolled-error-render": noHandRolledErrorRenderRule,
    "no-hand-rolled-sleep": noHandRolledSleepRule,
    "no-hand-spelled-git": noHandSpelledGitRule,
    "no-inline-slop-answer": noInlineSlopAnswerRule,
    "no-lifetime-outside-owner": noLifetimeOutsideOwnerRule,
    "no-react-effect": noReactEffectRule,
    "no-side-effect-in-predicate": noSideEffectInPredicateRule,
    "no-transposed-argument": noTransposedArgumentRule,
    "no-unproven-unknown-parameter": noUnprovenUnknownParameterRule,
    "require-captured-json-runtime": requireCapturedJsonRuntimeRule,
    "require-meta-runtime-import": requireMetaRuntimeImportRule,
  },
});

// oxlint-disable-next-line import/no-default-export -- Oxlint loads a JS plugin from its module's default export (`jsPlugins` in .oxlintrc.json)
export default anaPlugin;
