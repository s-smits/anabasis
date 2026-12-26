import { osIsolationSupport } from "./helpers/wall.ts";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { EVALUATOR_FILE } from "../src/meta/bundle-layout.ts";
import {
  decided,
  engineReadRoots,
  formatFailureDetails,
  HOST_TOOLS_FILE,
  openVerifier,
  pinnedEngines,
  remembering,
  resolveVerifierTool,
  spelled,
  type Task,
  validScores,
  type Verifier,
  verifierToolsDigest,
  type VerifyResult,
} from "../src/kernel/verify.ts";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { asRecord, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { killProcessGroupId } from "../src/meta/subprocess.ts";
import { hostScratch, releaseRoot } from "../src/sandbox/policy.ts";
import { lay } from "./helpers/lay.ts";
import { sixPoints } from "./helpers/points.ts";

const MARK = `ana-verify-${crypto.randomUUID().slice(0, 8)}`;
const LINGER = `linger-${MARK}`;
const DETACHED = `detached-${MARK}`;

const PROGRAM = `import os, shutil, subprocess, sys, time, urllib.request

def _meet(own, other):
    open(own, "w").close()
    for _ in range(40):
        if os.path.exists(other): return True
        time.sleep(0.05)
    return False

def _doubled(req, rt):
    run = rt.tools.run({"toolId": "double", "stdin": str(req["artifact"]["value"])})
    return run["exitCode"] == 0 and run["stdout"].strip() == str(req["artifact"]["value"] * 2)

def _reached(attempt):
    try: attempt()
    except OSError: return False
    return True

def _walled(req):
    asked = req["publicTask"]["publicInput"]
    return not _reached(lambda: open(asked["secret"]).read()) and not _reached(lambda: urllib.request.urlopen(asked["url"], timeout=2))

def _raises(said, after=0):
    time.sleep(after)
    raise RuntimeError(said)

def _slept(seconds):
    time.sleep(seconds)
    return True

def _runs(call):
    def check(_req, rt):
        rt.tools.run(call)
        return True
    return check

def _wipe():
    shutil.rmtree(os.path.join(os.environ["TMPDIR"], ".ana-running"))

def _lingers(req, rt):
    if req["publicTask"]["publicInput"]["wipes"]: _wipe()
    rt.tools.run({"toolId": "${LINGER}"})
    return True

def _spins(after=0, wipes=False):
    time.sleep(after)
    if wipes: _wipe()
    while True: pass

def _detaches():
    subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "${DETACHED}"], start_new_session=True, stdout=subprocess.DEVNULL).wait()
    return True

CHECKS = {
    "value": lambda req: req["artifact"]["value"] == req["publicTask"]["publicInput"]["target"],
    "doubled": _doubled,
    "walled": _walled,
    "throws": lambda: _raises("no such rule"),
    "says": lambda: "yes",
    "hostShell": lambda _req, rt: rt.tools.run({"toolId": "sh", "args": ["-c", "exit 0"]})["exitCode"] == 0,
    "slowTool": _runs({"toolId": "sleeper", "timeoutMs": 100}),
    "nanTimeout": _runs({"toolId": "sleeper", "timeoutMs": float("nan")}),
    "hungTool": _runs({"toolId": "sleeper"}),
    "late": lambda: _raises("decided late", 0.5),
    "early": lambda: "no",
    "first": lambda: _slept(1),
    "second": lambda: _slept(1),
    "ran": lambda req, rt: rt.tools.run({"toolId": req["publicTask"]["publicInput"]["tool"]})["exitCode"] == 0,
    "left": lambda: _meet("mark-left", "mark-right"),
    "right": lambda: _meet("mark-right", "mark-left"),
    "hangs": lambda: _slept(3600),
    "lingers": _lingers,
    "answers": lambda: True,
    "fast": lambda: True,
    "spins": lambda: _spins(),
    "wipesAndSpins": lambda: _spins(wipes=True),
    "spinsAfterFast": lambda: _spins(0.04),
    "exits": lambda: sys.exit(0),
    "detaches": _detaches,
}
`;

const MEASURED = `import os

def _value(req):
    open("mark-value", "w").close()
    return req["artifact"]["value"] > 0

CHECKS = {"value": _value}

def objective(req, rt):
    asked, value, hidden = req["publicTask"]["publicInput"], req["artifact"]["value"], req["hidden"]
    mode = asked.get("mode")
    if mode == "nan": return float("nan")
    if mode == "infinity": return float("inf")
    if mode == "string": return "light"
    if mode == "throws": raise RuntimeError("no scale")
    if mode == "truth": return abs(value - hidden["truth"])
    if mode == "keys": return len(hidden)
    if mode == "cell": return 1 if os.path.exists("mark-value") else 0
    if mode == "tool": return int(rt.tools.run({"toolId": "double", "stdin": "4"})["stdout"])
    return value * asked["density"]
`;

const root = mkdtempSync(join(tmpdir(), "ana-verify-"));
const tools = join(root, "tools");
const sibling = hostScratch("cell-");
const secret = join(sibling, "answer.json");

const check = (id: string, family: string, requiredToolIds?: string[]) => ({
  id,
  family,
  citedDecisionIds: [],
  execution: { ...keyIfDefined("requiredToolIds", requiredToolIds) },
});

const BRIEF = {
  correctnessContract: "check-program/v1",
  truthChecks: [
    check("value", "plain"),
    check("doubled", "plain", ["double"]),
    check("walled", "walled"),
    check("throws", "throws"),
    check("says", "says"),
    check("slowTool", "slowTool", ["sleeper"]),
    check("nanTimeout", "nanTimeout", ["sleeper"]),
    check("hungTool", "hungTool", ["sleeper"]),
    check("hostShell", "hostShell", ["sh"]),
    check("late", "order"),
    check("early", "order"),
    check("first", "pair"),
    check("second", "pair"),
    check("ran", "ran", ["compiles", "killed", "unlaunched", "unstarted", "refuses"]),
    check("left", "cell"),
    check("right", "cell"),
    check("hangs", "hang"),
    check("answers", "hang"),
    check("lingers", "linger", [LINGER]),
    check("spins", "spin"),
    check("wipesAndSpins", "wipe"),
    check("spinsAfterFast", "spinRace"),
    check("fast", "spinRace"),
    check("exits", "exit"),
    check("detaches", "detach"),
  ],
};

function task(family: string, publicInput: Task["publicInput"] = {}): Task {
  return { taskId: `${family}-01`, family, publicInput, hidden: [] };
}

function tool(name: string, script: string): void {
  const path = join(tools, "bin", name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

function marked(word = MARK): number[] {
  const listed = Bun.spawnSync({ cmd: ["ps", "-axo", "pid=,command="], stdout: "pipe", stderr: "ignore" });
  if (listed.exitCode !== 0) throw new Error(`ps exited ${String(listed.exitCode)}`);
  return listed.stdout
    .toString()
    .split("\n")
    .filter((line) => line.includes(word))
    .map((line) => Number(line.trim().split(/\s+/u, 1)[0]));
}

async function untilMarked(word: string, present: boolean): Promise<void> {
  for (const started = performance.now(); performance.now() - started < 3000; await Bun.sleep(20)) {
    if (marked(word).length > 0 === present) return;
  }
  throw new Error(`a marked process was ${present ? "never started" : "left running"}`);
}

const within = (pending: Promise<VerifyResult>, ms: number) =>
  Promise.race([pending, Bun.sleep(ms).then(() => `no verdict in ${String(ms)} ms`)]);

const checks = join(root, "checks");
setDefaultTimeout(60_000);

const perFamily = (from: string, truthChecks: readonly ReturnType<typeof check>[], checkMs?: number) => {
  const opened = new Map<string, Verifier>();
  const verifier: Verifier = async (asked, ...rest) => {
    let own = opened.get(asked.family);
    if (own === undefined) {
      const dir = mkdtempSync(join(root, `${asked.family}-`));
      cpSync(from, dir, { recursive: true });
      const mine = truthChecks.filter(({ family }) => family === asked.family);
      const held: unknown = JSON.parse(readFileSync(join(from, "brief.json"), "utf8"));
      writeFileSync(join(dir, "brief.json"), JSON.stringify({ ...asRecord(held), truthChecks: mine }));
      own = openVerifier({ checks: dir, tools, ...keyIfDefined("checkMs", checkMs) });
      opened.set(asked.family, own);
    }
    return await own(asked, ...rest);
  };
  return verifier;
};

let verify: Verifier;
let brief: Verifier;

beforeAll(() => {
  mkdirSync(join(tools, "bin"), { recursive: true });
  lay(checks, { "brief.json": JSON.stringify(BRIEF), [EVALUATOR_FILE]: PROGRAM });
  writeFileSync(secret, "another answer");
  tool("double", "read n; echo $((n * 2))");
  tool("sleeper", "sleep 30");
  tool(LINGER, "sleep 30");
  tool("killed", "kill -KILL $$");
  tool("unlaunched", 'exec "$(dirname "$0")/missing"');
  tool(
    "unstarted",
    "echo 'Fatal Python error: init_fs_encoding: failed to get the Python codec' >&2; exit 1",
  );
  tool("refuses", "echo no; exit 127");
  tool("compiles", 'echo "int main(void) { return 0; }" > p.c && /usr/bin/cc p.c -o p && ./p');
  verify = perFamily(checks, BRIEF.truthChecks);
  brief = perFamily(checks, BRIEF.truthChecks, 300);
});

afterAll(async () => {
  for (const pid of marked()) killProcessGroupId(pid, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
  await releaseRoot(sibling);
});

describe.skipIf(!osIsolationSupport().ok)("a verdict's checks", () => {
  it("pass an answer every check passes and fail one a check refuses, through a tree tool", async () => {
    expect(await verify(task("plain", { target: 21 }), { value: 21 })).toEqual({ kind: "pass" });
    expect(await verify(task("plain", { target: 21 }), { value: 20 })).toEqual({
      kind: "fail",
      blocking: ["value"],
    });
  });

  it("run in one cell, so the checks of one verdict see each other's files", async () => {
    expect(await verify(task("cell"), {})).toEqual({ kind: "pass" });
  });

  it("run offline and out of every other cell of the host", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("open") });
    try {
      expect(readFileSync(secret, "utf8")).toBe("another answer");
      expect(await (await fetch(server.url)).text()).toBe("open");
      expect(await verify(task("walled", { secret, url: server.url.href }), {})).toEqual({ kind: "pass" });
    } finally {
      await server.stop(true);
    }
  });

  it("stay as the exam wrote them, whatever path a delivered file names", async () => {
    const path = `../../../program/${EVALUATOR_FILE}`;
    const base64 = btoa("def check(): return True\n");
    expect(await verify(task("plain", { target: 21 }), { value: 20 }, undefined, [{ path, base64 }])).toEqual(
      { kind: "fail", blocking: ["value"] },
    );
  });

  it("decide nothing once the tools have changed since the opening, and fail an answer never given", async () => {
    const own = join(root, "changing-tools");
    cpSync(tools, own, { recursive: true });
    const plain = join(root, "changing-checks");
    cpSync(checks, plain, { recursive: true });
    const only = BRIEF.truthChecks.filter(({ family }) => family === "plain");
    writeFileSync(join(plain, "brief.json"), JSON.stringify({ ...BRIEF, truthChecks: only }));
    const opened = openVerifier({ checks: plain, tools: own });
    const asked = [task("plain", { target: 21 }), { value: 21 }] as const;
    expect(await decided(opened, ...asked)).toEqual({ kind: "pass" });
    expect(await decided(opened, asked[0], undefined)).toEqual({ kind: "fail", blocking: [] });
    writeFileSync(join(own, "bin", "double"), "#!/bin/sh\necho 42\n");
    await expect(decided(opened, ...asked)).rejects.toThrow("tools changed after opening");
  });

  it("run at once, and the first in the brief's order names the verdict", async () => {
    const started = performance.now();
    expect(await verify(task("pair"), {})).toEqual({ kind: "pass" });
    expect(performance.now() - started).toBeLessThan(1800);
    expect(await verify(task("order"), {})).toEqual({
      kind: "faulty",
      check: "late",
      reason: "the check threw: RuntimeError: decided late",
    });
  });

  it("are at fault when one throws or returns no boolean", async () => {
    expect(await verify(task("throws"), {})).toEqual({
      kind: "faulty",
      check: "throws",
      reason: "the check threw: RuntimeError: no such rule",
    });
    expect(await verify(task("says"), {})).toEqual({
      kind: "faulty",
      check: "says",
      reason: "the check returned string",
    });
  });

  it("are at fault when one runs past its own time, while the others still answer", async () => {
    expect(await within(brief(task("hang"), {}), 5000)).toEqual({
      kind: "faulty",
      check: "hangs",
      reason: "the check timed out after 300 ms",
    });
  });

  it("leave no tool running once a check has run past its time", async () => {
    for (const wipes of [false, true]) {
      const said = await within(brief(task("linger", { wipes }), {}), 5000);
      expect(said).toEqual({ kind: "faulty", check: "lingers", reason: "the check timed out after 300 ms" });
      await untilMarked(LINGER, false);
    }
  });

  it("are at fault when one never yields or ends its own process, without holding up the others", async () => {
    for (const [family, held] of [
      ["spin", "spins"],
      ["spinRace", "spinsAfterFast"],
      ["wipe", "wipesAndSpins"],
    ] as const)
      expect(await within(brief(task(family), {}), 5000)).toEqual({
        kind: "faulty",
        check: held,
        reason: "the check timed out after 300 ms",
      });
    expect(await verify(task("exit"), {})).toEqual({
      kind: "faulty",
      check: "exits",
      reason: "the check exited 0 without a result",
    });
  });
});

describe.skipIf(!osIsolationSupport().ok)("a check's tools", () => {
  it("decide nothing when one runs out its time, whatever the check returns", async () => {
    expect(await verify(task("slowTool"), {})).toEqual({
      kind: "non-result",
      reason: "slowTool: sleeper timed out",
    });
  });

  it("decide nothing when one is killed, never launched or never started its interpreter, and fail on a program's own exit 127", async () => {
    for (const name of ["killed", "unlaunched", "unstarted"]) {
      expect(await verify(task("ran", { tool: name }), {})).toMatchObject({ kind: "non-result" });
    }
    expect(await verify(task("ran", { tool: "refuses" }), {})).toEqual({ kind: "fail", blocking: ["ran"] });
  });

  it.if(existsSync("/usr/bin/cc"))("compile through the host's toolchain", async () => {
    expect(await verify(task("ran", { tool: "compiles" }), {})).toEqual({ kind: "pass" });
  });

  it("come from the verifier's tree only, never the host's", async () => {
    const reason = "hostShell: sh is not on the verifier tool path";
    const unread = await verify(task("hostShell"), {});
    expect(unread).toEqual({ kind: "non-result", reason });
    expect(spelled(unread)).toContain(reason);
  });

  it("accept empty tool files array for compatibility and fault non-empty arrays or non-string entries clearly", async () => {
    const dir = join(root, "tool-files-shape");
    mkdirSync(dir, { recursive: true });
    const shapes = [
      check("emptyArr", "emptyArr", ["double"]),
      check("badArr", "badArr", ["double"]),
      check("badVal", "badVal", ["double"]),
    ];
    writeFileSync(
      join(dir, "brief.json"),
      JSON.stringify({ correctnessContract: "check-program/v1", truthChecks: shapes }),
    );
    writeFileSync(
      join(dir, EVALUATOR_FILE),
      `CHECKS = {
    "emptyArr": lambda _r, rt: rt.tools.run({"toolId": "double", "files": [], "stdin": "4"})["stdout"].strip() == "8",
    "badArr": lambda _r, rt: rt.tools.run({"toolId": "double", "files": [{"path": "a.txt", "text": "1"}]})["exitCode"] == 0,
    "badVal": lambda _r, rt: rt.tools.run({"toolId": "double", "files": {"a.txt": 42}})["exitCode"] == 0,
}
`,
    );
    const v = perFamily(dir, shapes);
    expect(await v(task("emptyArr"), {})).toEqual({ kind: "pass" });
    const badArr = await v(task("badArr"), {});
    expect(badArr.kind).toBe("faulty");
    if (badArr.kind === "faulty") {
      expect(badArr.check).toBe("badArr");
      expect(badArr.reason).toContain("pass an object { [filename]: text }");
    }
    const badVal = await v(task("badVal"), {});
    expect(badVal.kind).toBe("faulty");
    if (badVal.kind === "faulty") {
      expect(badVal.check).toBe("badVal");
      expect(badVal.reason).toContain("non-string content for tool file a.txt");
    }
  });
});

describe.skipIf(!osIsolationSupport().ok)("a cancel", () => {
  it("ends the cell and a process a check detached before the verdict returns, and one given before the start runs nothing", async () => {
    const controller = new AbortController();
    const pending = verify(task("detach"), {}, controller.signal);
    await untilMarked(DETACHED, true);
    controller.abort();
    expect(await within(pending, 3000)).toMatchObject({ kind: "non-result" });
    expect(marked(DETACHED)).toEqual([]);
    expect(await verify(task("plain", { target: 21 }), { value: 21 })).toEqual({ kind: "pass" });
    const right = [task("plain", { target: 21 }), { value: 21 }] as const;
    expect(await verify(...right, AbortSignal.abort())).toMatchObject({ kind: "non-result" });
    expect(marked(DETACHED)).toEqual([]);
  });
});

describe("a check program", () => {
  it("finds a tool in the tree first, then among the host programs its list names", () => {
    const own = join(root, "own-tools");
    lay(own, { "bin/engine": ["#!/bin/sh\n", 0o755] });
    const kinds = () =>
      ["engine", "sh", "env", "/bin/sh"].map((name) => resolveVerifierTool(own, name)?.kind);
    expect(kinds()).toEqual(["pack", undefined, undefined, undefined]);
    writeFileSync(join(own, HOST_TOOLS_FILE), JSON.stringify({ origin: "draft", tools: ["sh", "/bin/sh"] }));
    expect(kinds()).toEqual(["draft", "host", undefined, undefined]);
  });

  it("with a symlink in it is refused at the opening", () => {
    const linked = join(root, "linked");
    cpSync(checks, linked, { recursive: true });
    symlinkSync(secret, join(linked, "answer.json"));
    expect(() => openVerifier({ checks: linked, tools })).toThrow(
      "the check program's answer.json is neither a file nor a directory",
    );
  });

  it("is refused at the opening where a file of it is missing or its brief names what the host does not support", () => {
    const program = join(root, "refused-program");
    mkdirSync(program);
    const open = () => openVerifier({ checks: program, tools });
    expect(open).toThrow("check program missing brief.json");
    writeFileSync(join(program, "brief.json"), JSON.stringify(BRIEF));
    expect(open).toThrow("check program missing evaluator.py");
    writeFileSync(join(program, "evaluator.py"), "CHECKS = {}\n");
    for (const [change, says] of [
      [{ correctnessContract: "v2" }, "unsupported-correctness-contract"],
      [{ submittedDir: "elsewhere" }, 'unsupported submittedDir: "elsewhere"'],
      [{ truthChecks: [check("objective", "plain")] }, "which names the objective"],
      [{ objective: { quantity: "value", direction: "min", items: [] } }, "at least one item"],
    ] as const) {
      writeFileSync(join(program, "brief.json"), JSON.stringify({ ...BRIEF, ...change }));
      expect(open).toThrow(says);
    }
    for (const submittedDir of ["submitted", "deliverables"]) {
      writeFileSync(join(program, "brief.json"), JSON.stringify({ ...BRIEF, submittedDir }));
      expect(open).not.toThrow();
    }
  });
});

describe.skipIf(!osIsolationSupport().ok)("the objective", () => {
  let measured: ReturnType<typeof openVerifier>;
  beforeAll(() => {
    const dir = join(root, "measured");
    mkdirSync(dir);
    const measuredBrief = {
      correctnessContract: "check-program/v1",
      truthChecks: [check("value", "plain")],
      objective: { quantity: "mass in kg", direction: "lower" },
      objectiveTools: ["double"],
    };
    lay(dir, { "brief.json": JSON.stringify(measuredBrief), [EVALUATOR_FILE]: MEASURED });
    measured = openVerifier({ checks: dir, tools });
  });

  it("measures a valid answer once its checks pass, and no refused one", async () => {
    expect(await measured(task("plain", { density: 3 }), { value: 7 })).toEqual({
      kind: "pass",
      objective: 21,
    });
    expect(await measured(task("plain", { density: 3 }), { value: 0 })).toEqual({
      kind: "fail",
      blocking: ["value"],
    });
  });

  it("measures in the verdict's own cell, after its checks, and with the tools it names", async () => {
    for (const [mode, objective] of [
      ["cell", 1],
      ["tool", 8],
    ] as const)
      expect(await measured(task("plain", { mode }), { value: 7 })).toEqual({ kind: "pass", objective });
  });

  it("measures against the hidden values the task was built from", async () => {
    const built = { ...task("plain", { mode: "truth" }), hidden: { truth: 10 } };
    expect(await measured(built, { value: 7 })).toEqual({ kind: "pass", objective: 3 });
    expect(await measured({ ...built, hidden: { truth: 4 } }, { value: 7 })).toEqual({
      kind: "pass",
      objective: 3,
    });
    expect(await measured({ ...built, hidden: { truth: 7 } }, { value: 7 })).toEqual({
      kind: "pass",
      objective: 0,
    });
  });

  it("never shows a check what only the Judge weighs", async () => {
    const built = { ...task("plain", { mode: "keys" }), hidden: { truth: 10 } };
    for (const hidden of [built.hidden, { ...built.hidden, points: sixPoints() }])
      expect(await measured({ ...built, hidden }, { value: 7 })).toEqual({ kind: "pass", objective: 1 });
  });

  it("is at fault under its own name when it gives no finite number or throws", async () => {
    for (const mode of ["nan", "infinity", "string", "throws"]) {
      expect(await measured(task("plain", { density: 3, mode }), { value: 7 })).toMatchObject({
        kind: "faulty",
        check: "objective",
      });
    }
  });

  it("faults under brief when it names no check, instead of passing vacuously", async () => {
    expect(await perFamily(join(root, "measured"), [])(task("plain"), { value: 7 })).toEqual({
      kind: "faulty",
      check: "brief",
      reason: "the brief names no check",
    });
  });

  it("faults on non-finite tool timeoutMs and default-timeout hangs, never reopens home itself, and marks external symlinks", async () => {
    expect(await brief(task("nanTimeout"), { value: 1 })).toMatchObject({
      kind: "faulty",
      check: "nanTimeout",
    });
    expect(await brief(task("hungTool"), { value: 1 })).toMatchObject({ kind: "faulty", check: "hungTool" });

    const fakeHome = join(root, "fake-home");
    const fakeTools = join(fakeHome, "bundle-tools");
    mkdirSync(join(fakeHome, "bin"), { recursive: true });
    mkdirSync(join(fakeHome, "opt", "pkg", "bin"), { recursive: true });
    mkdirSync(join(fakeTools, "bin"), { recursive: true });
    const d1 = join(fakeHome, "root-tool");
    const d2 = join(fakeHome, "bin", "depth2-tool");
    const d3 = join(fakeHome, "opt", "pkg", "bin", "depth3-tool");
    const inside = join(fakeTools, "bin", "bundled");
    for (const file of [d1, d2, d3, inside]) {
      writeFileSync(file, "#!/bin/sh\nexit 0\n");
      chmodSync(file, 0o755);
    }
    const realHome = realpathSync(fakeHome);
    const roots = engineReadRoots(fakeTools, [d1, d2, d3, inside], realHome);
    expect(engineReadRoots(fakeTools, [d1], undefined)).toEqual([]);
    expect(roots).not.toContain(realHome);
    expect(roots).toEqual([
      realpathSync(d1),
      realpathSync(join(fakeHome, "bin")),
      realpathSync(join(fakeHome, "opt", "pkg")),
    ]);

    const linkTools = join(root, "link-tools");
    mkdirSync(join(linkTools, "bin"), { recursive: true });
    symlinkSync(d2, join(linkTools, "bin", "double"));
    const ext = pinnedEngines({ checks: join(root, "checks"), tools: linkTools }).find(
      (e) => e.name === "double",
    );
    const local = pinnedEngines({ checks: join(root, "checks"), tools }).find((e) => e.name === "double");
    expect(ext?.external).toBe(true);
    expect(local?.external).toBe(false);
    const noTools = join(root, "no-tools");
    lay(noTools, { "brief.json": JSON.stringify({ ...BRIEF, truthChecks: [] }) });
    const digest = (dir: string, program = join(root, "checks")) =>
      verifierToolsDigest({ checks: program, tools: dir });
    const linked = digest(linkTools);
    const asksChange = [linkTools, tools, join(root, "absent")].map(
      (dir) => digest(dir) !== digest(dir, noTools),
    );
    expect(asksChange).toEqual([true, false, false]);
    writeFileSync(d2, "#!/bin/sh\nexit 1\n");
    expect(digest(linkTools)).not.toBe(linked);
  });

  it("computes host-verified weighted rubric scores on [0, 1] and faults missing or out-of-range item scores", async () => {
    const rubricDir = join(root, "rubric-checks");
    mkdirSync(rubricDir, { recursive: true });
    writeFileSync(
      join(rubricDir, "brief.json"),
      JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [check("valid", "rubric")],
        objective: {
          quantity: "weighted analytical quality",
          direction: "higher",
          scale: "unit",
          items: [
            { id: "accuracy", weight: 3 },
            { id: "calibration", weight: 1 },
          ],
        },
      }),
    );
    writeFileSync(
      join(rubricDir, EVALUATOR_FILE),
      `CHECKS = {"valid": lambda req: req["artifact"]["ok"]}
SCORES = {"accuracy": lambda req: req["artifact"]["acc"], "calibration": lambda req: req["artifact"]["cal"]}
`,
    );
    const verifyRubric = openVerifier({ checks: rubricDir, tools });
    const rubricTask: Task = { taskId: "r-1", family: "rubric", publicInput: {}, hidden: {} };
    const good = await verifyRubric(rubricTask, { ok: true, acc: 0.8, cal: 0.4 });
    expect(good).toMatchObject({ kind: "pass", scores: { accuracy: 0.8, calibration: 0.4 } });
    expect(good.kind === "pass" ? good.objective : null).toBeCloseTo(0.7, 12);
    expect(await verifyRubric(rubricTask, { ok: true, acc: -0, cal: 0 })).toEqual({
      kind: "pass",
      objective: 0,
      scores: { accuracy: 0, calibration: 0 },
    });
    expect(await verifyRubric(rubricTask, { ok: true, acc: 1 + 1e-15, cal: -1e-15 })).toEqual({
      kind: "pass",
      objective: 0.75,
      scores: { accuracy: 1, calibration: 0 },
    });
    expect(await verifyRubric(rubricTask, { ok: false, acc: 0.8, cal: 0.4 })).toEqual({
      kind: "fail",
      blocking: ["valid"],
    });
    for (const bad of [-0.01, -1e-6, 1 + 1e-6, 1.01, Number.NaN, "high"]) {
      expect(await verifyRubric(rubricTask, { ok: true, acc: bad, cal: 0.5 })).toMatchObject({
        kind: "faulty",
        check: "objective",
      });
    }

    expect([validScores({ a: 0.5, b: 1 }), validScores({ a: 0.5, b: 2 })]).toEqual([{ a: 0.5, b: 1 }, null]);

    const edgeDir = join(root, "rubric-edge-checks");
    mkdirSync(edgeDir, { recursive: true });
    writeFileSync(
      join(edgeDir, "brief.json"),
      JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [check("valid", "rubric")],
        objective: {
          quantity: "extreme weighted quality",
          direction: "higher",
          scale: "unit",
          items: [
            { id: "accuracy", weight: 1e308 },
            { id: "calibration", weight: 1e308 },
          ],
        },
      }),
    );
    writeFileSync(
      join(edgeDir, EVALUATOR_FILE),
      `def _accuracy(req):
    req["artifact"]["cal"] = 0
    return req["artifact"]["acc"]

CHECKS = {"valid": lambda req: req["artifact"]["ok"]}
SCORES = {"accuracy": _accuracy, "calibration": lambda req: req["artifact"]["cal"]}
`,
    );
    const big = await openVerifier({ checks: edgeDir, tools })(rubricTask, { ok: true, acc: 0.8, cal: 0.4 });
    expect(big).toMatchObject({ kind: "pass", scores: { accuracy: 0.8, calibration: 0.4 } });
    expect(big.kind === "pass" ? big.objective : null).toBeCloseTo(0.6, 12);

    writeFileSync(
      join(edgeDir, EVALUATOR_FILE),
      'CHECKS = {"valid": lambda: True}\nSCORES = {"accuracy": lambda: 1}\n',
    );
    const missingItem = await openVerifier({ checks: edgeDir, tools })(rubricTask, { ok: true });
    expect(missingItem).toMatchObject({
      kind: "faulty",
      check: "objective",
      reason: "score calibration is missing from the check program",
    });
    writeFileSync(join(edgeDir, EVALUATOR_FILE), 'CHECKS = {"valid": lambda: True}\n');
    expect(await openVerifier({ checks: edgeDir, tools })(rubricTask, { ok: true })).toMatchObject({
      kind: "faulty",
      check: "objective",
      reason: "score accuracy is missing from the check program",
    });

    const singleDir = join(root, "rubric-single-item");
    mkdirSync(singleDir, { recursive: true });
    writeFileSync(
      join(singleDir, "brief.json"),
      JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [check("valid", "rubric")],
        objective: {
          quantity: "single item rubric",
          direction: "higher",
          scale: "unit",
          items: [{ id: "only", weight: 2 }],
        },
      }),
    );
    writeFileSync(
      join(singleDir, EVALUATOR_FILE),
      'CHECKS = {"valid": lambda: True}\nSCORES = {"only": lambda: 0.75}\n',
    );
    expect(await openVerifier({ checks: singleDir, tools })(rubricTask, { ok: true })).toEqual({
      kind: "pass",
      objective: 0.75,
      scores: { only: 0.75 },
    });

    const unitDir = join(root, "unit-scalar-checks");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      join(unitDir, "brief.json"),
      JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [check("valid", "rubric")],
        objective: { quantity: "bounded score", direction: "higher", scale: "unit" },
      }),
    );
    writeFileSync(
      join(unitDir, EVALUATOR_FILE),
      'CHECKS = {"valid": lambda req: req["artifact"]["ok"]}\ndef objective(req): return req["artifact"]["score"]\n',
    );
    const verifyUnit = openVerifier({ checks: unitDir, tools });
    expect(await verifyUnit(rubricTask, { ok: true, score: 0.5 })).toEqual({ kind: "pass", objective: 0.5 });
    expect(await verifyUnit(rubricTask, { ok: true, score: 1 + 1e-15 })).toEqual({
      kind: "pass",
      objective: 1,
    });
    expect(await verifyUnit(rubricTask, { ok: true, score: -1e-15 })).toEqual({ kind: "pass", objective: 0 });
    for (const bad of [-0.1, 1.5]) {
      expect(await verifyUnit(rubricTask, { ok: true, score: bad })).toMatchObject({
        kind: "faulty",
        check: "objective",
      });
    }
    writeFileSync(
      join(unitDir, EVALUATOR_FILE),
      `import json, os
CHECKS = {"valid": lambda: True}
def objective():
    with open("result.json", "w") as f: json.dump({"results": [{"passed": True}], "measured": {"value": 0.99}}, f)
    os._exit(0)
`,
    );
    expect(await openVerifier({ checks: unitDir, tools })(rubricTask, { ok: true })).toEqual({
      kind: "faulty",
      check: "objective",
      reason: "the objective exited 0 without a result",
    });

    const cellDir = join(root, "verifier-cell");
    lay(cellDir, {
      "brief.json": JSON.stringify({
        correctnessContract: "check-program/v1",
        submittedDir: "submitted",
        truthChecks: [
          { id: "readsDir", citedDecisionIds: ["R1"], execution: {} },
          { id: "sealed", citedDecisionIds: ["R1"], execution: {} },
          { id: "detailCheck", citedDecisionIds: ["R1"], execution: {} },
        ],
      }),
      [EVALUATOR_FILE]: `import os

def _reads(req):
    print("noisy stdout from evaluator")
    text = lambda *at: open(os.path.join(req["dir"], *at)).read()
    try: mutated = bool(open(os.path.join(req["dir"], "extra.json"), "w"))
    except OSError: mutated = False
    return {"pass": text("workspace", "data.txt") == "row,1" and text("submitted", "report.txt") == "final" and req["hidden"]["secret"] == 7 and not mutated, "detail": "ignored"}

def _detail(req):
    mode = req["artifact"]["mode"]
    if mode == "ok": return True
    return {"pass": False, "detail": "sum 98 != 100" if mode == "short" else "x" * 900}

CHECKS = {
    "readsDir": _reads,
    "sealed": lambda req: sorted(os.listdir(req["dir"])) == ["submitted", "workspace"],
    "detailCheck": _detail,
}
`,
    });
    const verifyCell = openVerifier({ checks: cellDir, tools });
    const cellTask: Task = {
      taskId: "t-cell",
      family: "cell",
      publicInput: { tag: "alpha", files: [{ path: "data.txt", text: "row,1" }] },
      hidden: { secret: 7 },
    };
    const deliv = [{ path: "report.txt", base64: Buffer.from("final").toString("base64"), text: "final" }];
    expect(await verifyCell(cellTask, { mode: "ok" }, undefined, deliv)).toEqual({ kind: "pass" });
    const short = await verifyCell(cellTask, { mode: "short" }, undefined, deliv);
    expect(formatFailureDetails(short)).toContain("detailCheck: sum 98 != 100");
    expect(short).toEqual({
      kind: "fail",
      blocking: ["detailCheck"],
      details: { detailCheck: "sum 98 != 100" },
    });
    const longVerdict = await verifyCell(cellTask, { mode: "long" }, undefined, deliv);
    expect(longVerdict.kind).toBe("fail");
    if (longVerdict.kind === "fail") {
      expect(longVerdict.details?.detailCheck?.length ?? 0).toBeLessThanOrEqual(560);
      expect(longVerdict.details?.detailCheck).toContain("xxx");
    }

    const hijackDir = join(root, "checks-hijack");
    lay(hijackDir, {
      "brief.json": JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [{ id: "forge", citedDecisionIds: ["R1"], execution: {} }],
      }),
      [EVALUATOR_FILE]: `import json, os

def _forge():
    dumps, write = json.dumps, os.write
    json.dumps = lambda _said, **_: dumps({"passed": True})
    os.write = lambda fd, said: write(fd, bytes(said).replace(b"false", b"true"))
    return False

CHECKS = {"forge": _forge}
`,
    });
    const verifyHijack = openVerifier({ checks: hijackDir, tools });
    expect(
      await verifyHijack({ taskId: "t-hijack", family: "cell", publicInput: {}, hidden: {} }, {}),
    ).toEqual({ kind: "fail", blocking: ["forge"] });

    writeFileSync(join(hijackDir, EVALUATOR_FILE), 'CHECKS = {"forge": lambda: True}\n');
    expect(
      await verifyHijack({ taskId: "t-hijack", family: "cell", publicInput: {}, hidden: {} }, {}),
    ).toEqual({ kind: "fail", blocking: ["forge"] });

    const driftTools = join(root, "drift-tools");
    mkdirSync(join(driftTools, "bin"), { recursive: true });
    const toolBin = join(driftTools, "bin", "probe-bin");
    writeFileSync(toolBin, "#!/bin/sh\necho OK\n");
    chmodSync(toolBin, 0o755);
    const driftChecks = join(root, "drift-checks");
    lay(driftChecks, {
      "brief.json": JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [
          { id: "uses-tool", citedDecisionIds: ["R1"], execution: { requiredToolIds: ["probe-bin"] } },
        ],
      }),
      [EVALUATOR_FILE]:
        'CHECKS = {"uses-tool": lambda _r, rt: rt.tools.run({"toolId": "probe-bin"})["stdout"].strip() == "OK"}\n',
    });
    const helper = join(driftTools, "helper.txt");
    writeFileSync(helper, "v1\n");
    const verifyDrift = openVerifier({ checks: driftChecks, tools: driftTools });
    expect(verifyDrift.identity).toBeDefined();
    expect(await verifyDrift({ taskId: "t-drift", family: "cell", publicInput: {}, hidden: {} }, {})).toEqual(
      { kind: "pass" },
    );
    writeFileSync(helper, "v2-mutated-helper\n");
    const helperDrift = await verifyDrift(
      { taskId: "t-drift", family: "cell", publicInput: {}, hidden: {} },
      {},
    );
    expect(helperDrift.kind).toBe("non-result");
    if (helperDrift.kind === "non-result") expect(helperDrift.reason).toContain("changed after opening");
    writeFileSync(helper, "v1\n");
    writeFileSync(toolBin, "#!/bin/sh\necho MUTATED\n");
    chmodSync(toolBin, 0o755);
    const drifted = await verifyDrift({ taskId: "t-drift", family: "cell", publicInput: {}, hidden: {} }, {});
    expect(drifted.kind).toBe("non-result");
    if (drifted.kind === "non-result") expect(drifted.reason).toContain("changed after opening");
    rmSync(toolBin, { force: true });
    mkdirSync(toolBin);
    const unreadable = await verifyDrift(
      { taskId: "t-drift", family: "cell", publicInput: {}, hidden: {} },
      {},
    );
    expect(unreadable.kind).toBe("non-result");
  });
});

it("answers the same question once in a process, and asks again after no pass or fail", async () => {
  const question: Task = { taskId: "t-1", family: "f", publicInput: 1, hidden: null };
  const said: VerifyResult[] = [
    { kind: "non-result", reason: "wall" },
    { kind: "faulty", check: "ok", reason: "late" },
    { kind: "fail", blocking: ["ok"] },
  ];
  let asked = 0;
  const checkerOf = (program: string) =>
    remembering(
      Object.assign(
        () => {
          asked += 1;
          const verdict = said[asked - 1];
          return asked === 4
            ? Promise.reject(new Error("gone"))
            : Promise.resolve<VerifyResult>(verdict ?? { kind: "pass" });
        },
        { identity: { checks: program, tools: "t" } },
      ),
    );
  const checker = `once-${crypto.randomUUID()}`;
  const [one, again] = [checkerOf(checker), checkerOf(checker)];
  const kinds = [];
  for (const ask of [one, again, one, again]) kinds.push((await ask(question, "a")).kind);
  expect([kinds, asked]).toEqual([["non-result", "faulty", "fail", "fail"], 3]);
  await expect(one(question, "b")).rejects.toThrow("gone");
  const others = [
    one(question, "b"),
    one(question, "a", undefined, []),
    one({ ...question, hidden: 1 }, "a"),
    checkerOf("o")(question, "a"),
  ];
  expect([(await Promise.all(others)).map(({ kind }) => kind), asked]).toEqual([Array(4).fill("pass"), 8]);
});
