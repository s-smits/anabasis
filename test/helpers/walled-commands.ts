import { solveIsolationPolicy } from "../../src/sandbox/isolation.ts";
import { solveDirs } from "../../src/sandbox/policy.ts";
import { capturedJsonStringify } from "../../src/meta/json-runtime.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { makeSolveDirs, runSandboxed } from "../../src/tools/command.ts";
import { claimRoot } from "../../src/sandbox/sandbox-root.ts";

const [repoRoot = "", ...commands] = runtimeProcess.argv.slice(2);
const dirs = solveDirs(`walled-commands-${String(runtimeProcess.pid)}`);
const release = await claimRoot(dirs.root);
makeSolveDirs(dirs);
const base = solveIsolationPolicy({ repoRoot });
if ("unsupported" in base) throw new Error(`this host cannot run the isolation: ${base.unsupported}`);
const wall = { base, dirs, toolTree: null, limits: { shellDefaultSeconds: 30, shellMaxSeconds: 30 } };
async function said(command: string): Promise<string> {
  let output = "";
  await runSandboxed(wall, command, {
    onData: (data) => {
      output += data.toString("utf8");
    },
  });
  return output.trim();
}
const answers: string[] = [];
for (const command of commands) answers.push(await said(command));
await release();
console.log(capturedJsonStringify(answers));
