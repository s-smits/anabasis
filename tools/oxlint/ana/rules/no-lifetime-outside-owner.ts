// no fix
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import type { RuleExample } from "../../rule-examples.ts";
import { isOneOf, isTestFile } from "../shared.ts";

const BY_PID = /^(?:runtimeProcess|process)\.kill$/u;
const LIFETIME_OWNERS = ["src/sandbox/isolation.ts", "src/meta/subprocess.ts"];
const SPAWN_RE = /\b(?:Bun\.spawn|Bun\.spawnSync|capturedSpawn|spawnSync|execFile|execFileSync)\b/u;

export const noLifetimeOutsideOwnerRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Process lifetime belongs to its launch owner, not to each caller.",
      examples: [
        {
          before:
            'const child = Bun.spawn(["bun", "tools/demo/worker.ts"]);\nsetTimeout(() => child.kill(), 60_000);',
          after:
            'import { killProcessGroup } from "#src/meta/subprocess.ts";\n\nconst child = Bun.spawn(["bun", "tools/demo/worker.ts"], { detached: true });\nsetTimeout(() => killProcessGroup(child, "SIGTERM"), 60_000);',
        },
        {
          before:
            'const child = Bun.spawn(["bun", "tools/demo/worker.ts"], { detached: true });\nif (await stopAsked()) child.kill("SIGKILL");',
          after:
            'import { terminateAndReapProcessGroupId } from "#src/meta/subprocess.ts";\n\nconst child = Bun.spawn(["bun", "tools/demo/worker.ts"], { detached: true });\nif (await stopAsked()) await terminateAndReapProcessGroupId(child.pid);',
        },
      ] satisfies RuleExample[],
    },
    messages: {
      secondOwner:
        "This file spawns a child and kills it, which makes it a second owner of process lifetime beside `stageCommandIsolation` (src/sandbox/isolation.ts). Settle the teardown there, or signal the group through `killProcessGroup` or `terminateAndReapProcessGroupId` (src/meta/subprocess.ts): a kill here races the owner's own, signals one process rather than its group, and reads as proof the child is gone.",
    },
  },
  createOnce(context) {
    let spawn: ESTree.CallExpression | null = null;
    let kills = false;
    return {
      before: () => {
        spawn = null;
        kills = false;
        return !isTestFile(context.filename) && !isOneOf(context.filename, LIFETIME_OWNERS);
      },
      CallExpression(node) {
        const text = context.sourceCode.getText(node.callee);
        if (SPAWN_RE.test(text)) spawn ??= node;
        const zeroSignal = node.arguments[1]?.type === "Literal" && node.arguments[1].value === 0;
        if (text.endsWith(".kill") && !zeroSignal && !BY_PID.test(text)) kills = true;
      },
      "Program:exit": () => {
        if (spawn !== null && kills) context.report({ node: spawn, messageId: "secondOwner" });
      },
    };
  },
});
