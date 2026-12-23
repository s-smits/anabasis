import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { processGroupExists } from "../src/meta/subprocess.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";

const LIVE_SEAT = resolve(import.meta.dir, "../.claude/skills/try-before-launch/scripts/live-seat.ts");
const tmp = mkdtempSync(join(tmpdir(), "ana-live-seat-start-"));
const SEAT = `
import { appendFileSync, rmSync } from "node:fs";
const [act, name] = [process.argv[2], process.argv.at(-1)];
const log = \`.ana/d2/\${name}/log.jsonl\`;
if (act === "fails") {
  console.error("the engine is missing");
  process.exit(3);
}
if (act === "spends") {
  const data = { session: "d-1", pass: 1, verdict: "stands", billed: 5 };
  appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), kind: "referee.draft", data }) + "\\n");
}
if (act === "loses its log") rmSync(log);
if (act !== "finishes") {
  Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
  await Bun.sleep(600_000);
}
`;

beforeAll(() => {
  writeFileSync(join(tmp, "seat.ts"), SEAT);
  gitText(tmp, "init", "-q");
  gitText(tmp, "add", "seat.ts");
  gitText(tmp, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seat");
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function seated(act: string, name: string, past = 0) {
  const folder = join(tmp, ".ana", "d2", name);
  mkdirSync(folder, { recursive: true });
  const event = logged("2026-12-01T00:00:00.000Z", "draft.started", { session: "d-0" });
  lay(folder, {
    "log.jsonl": `${JSON.stringify(event)}\n`.repeat(1 + past),
    "seed.json": JSON.stringify({ events: 1 }),
  });
  const out = join(tmp, name);
  const flags = `start --tree ${tmp} --name ${name} --out ${out} --cap 1 --minutes 5 --debrief unread`;
  const child = Bun.spawn([process.execPath, LIVE_SEAT, ...flags.split(" "), "--", "seat.ts", act], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const result = Promise.all([child.exited, child.stdout.text(), child.stderr.text()]).then(
    ([code, stdout, stderr]) => ({ code, said: stdout + stderr }),
  );
  return { child, out, result };
}

async function seatPid(out: string): Promise<number> {
  const until = Date.now() + 20_000;
  while (!existsSync(`${out}.json`)) {
    if (Date.now() > until) throw new Error(`${out}.json was never written`);
    await Bun.sleep(20);
  }
  return parseJsonAs<{ pid: number }>(readFileSync(`${out}.json`, "utf8")).pid;
}

async function stopVerb(out: string): Promise<{ readonly code: number; readonly said: string }> {
  const child = Bun.spawn([process.execPath, LIVE_SEAT, "stop", out], { stdout: "pipe", stderr: "pipe" });
  const [code, said] = await Promise.all([child.exited, child.stdout.text()]);
  return { code, said };
}

describe("live-seat start", () => {
  it("tells a failed command from a finished one and keeps the first seat's record", async () => {
    const [failed, finished] = [seated("fails", "sim-fails"), seated("finishes", "sim-finishes", 2)];
    const [first, second] = await Promise.all([failed.result, finished.result]);
    expect(first.code).toBe(1);
    expect(first.said).toContain("sim-fails ended by itself with exit 3\nthe engine is missing");
    expect(second.said).toContain("sim-finishes ended by itself\n");
    expect(second.said).toContain("the seed already ran 2 events past its cut");
    expect(first.said).not.toContain("past its cut");
    expect(existsSync(`${failed.out}.stopped`)).toBe(false);

    const kept = readFileSync(`${failed.out}.json`, "utf8");
    const again = await seated("finishes", "sim-fails").result;
    expect(again.code).not.toBe(0);
    expect(again.said).toContain("already holds a seat");
    expect(readFileSync(`${failed.out}.json`, "utf8")).toBe(kept);
  });

  it("ends the seat with its starter, its spending limit, a stop or a lost log", async () => {
    const [signalled, spent, stopped, lost] = [
      seated("waits", "sim-signalled"),
      seated("spends", "sim-spent"),
      seated("waits", "sim-stopped"),
      seated("loses its log", "sim-lost"),
    ];
    const pids = await Promise.all([signalled, spent, stopped, lost].map(({ out }) => seatPid(out)));
    signalled.child.kill("SIGTERM");
    expect(await stopVerb(stopped.out)).toEqual({ code: 0, said: "sim-stopped stopped\n" });
    const ends = await Promise.all([signalled.result, spent.result, stopped.result, lost.result]);

    expect(ends.map(({ code }) => code)).toEqual([1, 1, 1, 1]);
    expect(pids.map(processGroupExists)).toEqual([false, false, false, false]);
    expect(ends[0].said).toContain("sim-signalled stopped at SIGTERM to its start");
    expect(ends[1].said).toContain("sim-spent stopped at its cap, $5.00 of $1");
    expect(ends[2].said).toContain("sim-stopped stopped at live-seat stop");
    expect(ends[0].said).toContain("debrief skipped on manual stop");
    expect(ends[2].said).toContain("debrief skipped on manual stop");
    expect(ends[1].said).toContain("debrief failed");
  }, 60_000);

  it("starts nothing under a Bun the tree does not pin", async () => {
    const manifest = join(tmp, "package.json");
    writeFileSync(manifest, JSON.stringify({ packageManager: "bun@0.0.1", engines: { bun: "0.0.1" } }));
    const { out, result } = seated("finishes", "sim-wrong-bun");
    const { code, said } = await result;
    rmSync(manifest);
    expect(code).not.toBe(0);
    expect(said).toContain("must pin the executing Bun");
    expect(existsSync(`${out}.json`)).toBe(false);
  });

  it("says when the tree's commit does not name the code that runs", async () => {
    writeFileSync(join(tmp, "seat.ts"), `${SEAT}\n`);
    const { said } = await seated("finishes", "sim-edited").result;
    expect(said).toContain("the tree has uncommitted edits");
    expect(JSON.parse(readFileSync(join(tmp, "sim-edited.json"), "utf8"))).toMatchObject({ edited: true });
  });
});
