import { existsSync, mkdtempSync, readFileSync, realpathSync } from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { capturedExecPath } from "#src/meta/process.ts";

const SCRIPTS = join(import.meta.dir, "..", "..", ".claude", "skills", "test-code-alignment", "scripts");
export const SCRIPT = join(SCRIPTS, "mutate.ts");

export const scratchRoot = () => realpathSync(mkdtempSync(join(tmpdir(), "ana-mutate-")));

export const localPipe = () =>
  ({ env: { ...Bun.env, ANA_CHECK_HOST: "here", ANA_HOSTS: "[]" }, stdout: "pipe", stderr: "pipe" }) as const;

export const runScript = (...argv: string[]) =>
  Bun.spawnSync([capturedExecPath, SCRIPT, ...argv], localPipe());
export const runReach = (...argv: string[]) =>
  Bun.spawnSync([capturedExecPath, join(SCRIPTS, "reach.ts"), ...argv], localPipe());
export const runNightly = (target: string, stateDir: string, extra: readonly string[] = []) =>
  Bun.spawnSync(
    [capturedExecPath, join(SCRIPTS, "nightly.ts"), target, "--state", stateDir, "--timeout", "30", ...extra],
    localPipe(),
  );

interface Row {
  readonly id: string;
  readonly line: number;
  readonly label: string;
  readonly killed: Readonly<Record<string, boolean | null>>;
}
export const rowsOf = (out: string): Row[] =>
  existsSync(out)
    ? readFileSync(out, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(
          // SAFETY: every line is one the script appended, a mutant and its suites' verdicts.
          (line) => JSON.parse(line) as Row,
        )
    : [];
