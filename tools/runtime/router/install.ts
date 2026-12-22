import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "#src/meta/filesystem.ts";
import { dirname, join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";

const OURS = "# The one bun router";
const say = (line: string): void => console.log(`router: ${line}`);

const home = runtimeProcess.env.HOME ?? "";
if (home === "") throw new Error("HOME is not set, so there is no ~/.local to install into");
const shim = join(home, ".local", "bin", "bun");
const router = readFileSync(join(import.meta.dir, "bun"), "utf8");
const found = existsSync(shim) ? readFileSync(shim, "utf8") : null;
if (found === router) say(`${shim} already matches`);
else {
  mkdirSync(dirname(shim), { recursive: true });
  if (found !== null && !found.includes(OURS)) {
    const aside = `${shim}.before-router-${String(Date.now())}`;
    renameSync(shim, aside);
    say(`moved ${shim} aside to ${aside}`);
  }
  const next = `${shim}.new-${String(runtimeProcess.pid)}`;
  writeFileSync(next, router, { mode: 0o755 });
  renameSync(next, shim);
  say(`wrote ${shim}`);
}
const shell = runtimeProcess.env.SHELL ?? "/bin/sh";
const first = decodeOutput(runSync([shell, "-lic", "command -v bun"], { timeout: 30_000 }).stdout)
  .trim()
  .split("\n")
  .at(-1);
if (first !== shim) {
  say(
    `a login shell's bun is ${first ?? "missing"}, not the router: put this last in ${shell}'s startup file`,
  );
  say(`  export PATH="$HOME/.local/bin:$PATH"`);
}
