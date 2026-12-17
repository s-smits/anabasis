import { eslintCompatPlugin } from "@oxlint/plugins";
import { noCommentsRule } from "./rules/no-comments.ts";
import { noFocusedOrSkippedTestRule } from "./rules/no-focused-or-skipped-test.ts";
import { noHandReadArgvRule } from "./rules/no-hand-read-argv.ts";
import { noHandRolledErrorRenderRule } from "./rules/no-hand-rolled-error-render.ts";
import { noHandRolledJsonNarrowRule } from "./rules/no-hand-rolled-json-narrow.ts";
import { noHandRolledSleepRule } from "./rules/no-hand-rolled-sleep.ts";
import { noHandSpelledGitRule } from "./rules/no-hand-spelled-git.ts";
import { noInlineSlopAnswerRule } from "./rules/no-inline-slop-answer.ts";
import { noLifetimeOutsideOwnerRule } from "./rules/no-lifetime-outside-owner.ts";
import { noMathRandomRule } from "./rules/no-math-random.ts";
import { noReactEffectRule } from "./rules/no-react-effect.ts";
import { noShortCircuitedAwaitRule } from "./rules/no-short-circuited-await.ts";
import { noSideEffectInPredicateRule } from "./rules/no-side-effect-in-predicate.ts";
import { noTimedTestSentinelRule } from "./rules/no-timed-test-sentinel.ts";
import { noTransposedArgumentRule } from "./rules/no-transposed-argument.ts";
import { noUnprovenUnknownParameterRule } from "./rules/no-unproven-unknown-parameter.ts";
import { requireAbortRaceGuardRule } from "./rules/require-abort-race-guard.ts";
import { requireCapturedJsonRuntimeRule } from "./rules/require-captured-json-runtime.ts";
import { requireMetaRuntimeImportRule } from "./rules/require-meta-runtime-import.ts";

const anaPlugin = eslintCompatPlugin({
  meta: { name: "ana" },
  rules: {
    "no-comments": noCommentsRule,
    "no-focused-or-skipped-test": noFocusedOrSkippedTestRule,
    "no-hand-read-argv": noHandReadArgvRule,
    "no-hand-rolled-error-render": noHandRolledErrorRenderRule,
    "no-hand-rolled-json-narrow": noHandRolledJsonNarrowRule,
    "no-hand-rolled-sleep": noHandRolledSleepRule,
    "no-hand-spelled-git": noHandSpelledGitRule,
    "no-inline-slop-answer": noInlineSlopAnswerRule,
    "no-lifetime-outside-owner": noLifetimeOutsideOwnerRule,
    "no-math-random": noMathRandomRule,
    "no-react-effect": noReactEffectRule,
    "no-short-circuited-await": noShortCircuitedAwaitRule,
    "no-side-effect-in-predicate": noSideEffectInPredicateRule,
    "no-timed-test-sentinel": noTimedTestSentinelRule,
    "no-transposed-argument": noTransposedArgumentRule,
    "no-unproven-unknown-parameter": noUnprovenUnknownParameterRule,
    "require-abort-race-guard": requireAbortRaceGuardRule,
    "require-captured-json-runtime": requireCapturedJsonRuntimeRule,
    "require-meta-runtime-import": requireMetaRuntimeImportRule,
  },
});

// oxlint-disable-next-line import/no-default-export -- Oxlint loads a JS plugin from its module's default export
export default anaPlugin;
