import { osIsolationSupport } from "./helpers/wall.ts";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { EVALUATOR_FILE } from "../src/meta/bundle-layout.ts";
import {
  applicableTruthChecks,
  checkEvaluationRequest,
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
import { keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { killProcessGroupId } from "../src/meta/subprocess.ts";
import { hostScratch, releaseRoot } from "../src/sandbox/policy.ts";
import { lay } from "./helpers/lay.ts";
import { sixPoints } from "./helpers/points.ts";

const MARK = `ana-verify-${crypto.randomUUID().slice(0, 8)}`;
const LINGER = `linger-${MARK}`;
const DETACHED = `detached-${MARK}`;

const PROGRAM = `import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { same } from "./reference/model.ts";
const meet = async (own, other) => {
  writeFileSync(own, "here");
  for (let waited = 0; waited < 2000; waited += 50) {
    if (existsSync(other)) return true;
    await Bun.sleep(50);
  }
  return false;
};
export const checks = {
  value: (req) => same(req.artifact.value, req.publicTask.publicInput.target),
  doubled: async (req) => {
    const run = await req.runtime.tools.run({ toolId: "double", stdin: String(req.artifact.value) });
    return run.exitCode === 0 && run.stdout.trim() === String(req.artifact.value * 2);
  },
  walled: async (req) => {
    let read = true;
    try { readFileSync(req.publicTask.publicInput.secret); } catch { read = false; }
    let fetched = true;
    try { await fetch(req.publicTask.publicInput.url); } catch { fetched = false; }
    return !read && !fetched;
  },
  projected: (req) => !("note" in req.artifact) && "b" in req.publicTask.publicInput,
  narrowed: (req) => "note" in req.artifact && !("b" in req.publicTask.publicInput),
  throws: () => { throw new Error("no such rule"); },
  says: () => "yes",
  hostShell: async (req) => (await req.runtime.tools.run({ toolId: "sh", args: ["-c", "exit 0"] })).exitCode === 0,
  slowTool: async (_req, runtime) => {
    await runtime.tools.run({ toolId: "sleeper", timeoutMs: 100 });
    return true;
  },
  nanTimeout: async (_req, runtime) => {
    await runtime.tools.run({ toolId: "sleeper", timeoutMs: Number.NaN });
    return true;
  },
  hungTool: async (_req, runtime) => {
    await runtime.tools.run({ toolId: "sleeper" });
    return true;
  },
  late: async () => {
    await Bun.sleep(500);
    throw new Error("decided late");
  },
  early: () => "no",
  first: async () => (await Bun.sleep(1000), true),
  second: async () => (await Bun.sleep(1000), true),
  ran: async (req) => (await req.runtime.tools.run({ toolId: req.publicTask.publicInput.tool })).exitCode === 0,
  left: () => meet("mark-left", "mark-right"),
  right: () => meet("mark-right", "mark-left"),
  hangs: () => new Promise(() => {}),
  lingers: async (req) => {
    if (req.publicTask.publicInput.wipes) rmSync(join(process.env.TMPDIR, ".ana-running"), { recursive: true });
    await req.runtime.tools.run({ toolId: "${LINGER}" });
    return true;
  },
  answers: () => true,
  fast: () => true,
  spins: () => { for (;;) {} },
  wipesAndSpins: () => {
    rmSync(join(process.env.TMPDIR, ".ana-running"), { recursive: true });
    for (;;) {}
  },
  spinsAfterFast: async () => {
    await Bun.sleep(40);
    for (;;) {}
  },
  olderSpins: async () => {
    await Bun.sleep(40);
    for (;;) {}
  },
  newerWaits: async () => {
    await Bun.sleep(250);
    return true;
  },
  exits: () => process.exit(0),
  detaches: async () => {
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)", "${DETACHED}"], {
      detached: true,
      stdout: "ignore",
    });
    await child.exited;
    return true;
  },
};
`;

const MEASURED = `import { existsSync, writeFileSync } from "node:fs";
export const checks = {
  value: (req) => (writeFileSync("mark-value", "here"), req.artifact.value > 0),
  sees: (req) => req.hidden.length === 0,
};
export const objective = (req) => {
  const mode = req.publicTask.publicInput.mode;
  if (mode === "nan") return Number.NaN;
  if (mode === "infinity") return Number.POSITIVE_INFINITY;
  if (mode === "string") return "light";
  if (mode === "throws") throw new Error("no scale");
  if (mode === "truth") return Math.abs(req.artifact.value - req.hidden.truth);
  if (mode === "keys") return Object.keys(req.hidden).length;
  if (mode === "cell") return existsSync("mark-value") ? 1 : 0;
  if (mode === "tool") return req.runtime.tools.run({ toolId: "double", stdin: "4" }).then((ran) => Number(ran.stdout));
  return req.artifact.value * req.publicTask.publicInput.density;
};
`;

const root = mkdtempSync(join(tmpdir(), "ana-verify-"));
const tools = join(root, "tools");
const sibling = hostScratch("cell-");
const secret = join(sibling, "answer.json");

const check = (
  id: string,
  family: string,
  paths: { artifact?: string[]; input?: string[]; tools?: string[] } = {},
) => ({
  id,
  execution: {
    families: [family],
    artifactPaths: paths.artifact ?? [],
    publicInputPaths: paths.input ?? [],
    hidden: "none",
    ...keyIfDefined("requiredToolIds", paths.tools),
    evidence: { kind: "authored" },
  },
});

const BRIEF = {
  correctnessContract: "check-program/v1",
  truthChecks: [
    check("value", "plain", { artifact: ["$.value"], input: ["$.target"] }),
    check("doubled", "plain", { artifact: ["$.value"], tools: ["double"] }),
    check("walled", "walled", { input: ["$.secret", "$.url"] }),
    check("projected", "projected", { artifact: ["$.value"], input: ["$"] }),
    check("narrowed", "projected", { artifact: ["$"], input: ["$.a"] }),
    check("throws", "throws"),
    check("says", "says"),
    check("slowTool", "slowTool", { tools: ["sleeper"] }),
    check("nanTimeout", "nanTimeout", { tools: ["sleeper"] }),
    check("hungTool", "hungTool", { tools: ["sleeper"] }),
    check("hostShell", "hostShell", { tools: ["sh"] }),
    check("late", "order"),
    check("early", "order"),
    check("first", "pair"),
    check("second", "pair"),
    check("ran", "ran", {
      input: ["$.tool"],
      tools: ["compiles", "killed", "unlaunched", "unstarted", "refuses"],
    }),
    check("left", "cell"),
    check("right", "cell"),
    check("hangs", "hang"),
    check("answers", "hang"),
    check("lingers", "linger", { input: ["$.wipes"], tools: [LINGER] }),
    check("spins", "spin"),
    check("wipesAndSpins", "wipe"),
    check("spinsAfterFast", "spinRace"),
    check("fast", "spinRace"),
    check("olderSpins", "spinOldest"),
    check("newerWaits", "spinOldest"),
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

let verify: ReturnType<typeof openVerifier>;
let brief: ReturnType<typeof openVerifier>;

beforeAll(() => {
  mkdirSync(join(checks, "reference"), { recursive: true });
  mkdirSync(join(tools, "bin"), { recursive: true });
  lay(checks, {
    "brief.json": JSON.stringify(BRIEF),
    "evaluator.ts": PROGRAM,
    "reference/model.ts": "export const same = (a, b) => a === b;\n",
  });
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
  verify = openVerifier({ checks, tools });
  brief = openVerifier({ checks, tools, checkMs: 300 });
});

afterAll(async () => {
  for (const pid of marked()) killProcessGroupId(pid, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
  await releaseRoot(sibling);
});

describe.skipIf(!osIsolationSupport().ok)("a verdict's checks", () => {
  it("pass an answer every check passes and fail one a check refuses, through an imported module and a tree tool", async () => {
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

  it("read only the paths they declare, of the answer and of the task", async () => {
    expect(await verify(task("projected", { a: 1, b: 2 }), { value: 1, note: "undeclared" })).toEqual({
      kind: "pass",
    });
  });

  it("stay as the exam wrote them, whatever path a delivered file names", async () => {
    const path = "../../../program/reference/model.ts";
    const base64 = btoa("export const same = () => true;");
    expect(await verify(task("plain", { target: 21 }), { value: 20 }, undefined, [{ path, base64 }])).toEqual(
      { kind: "fail", blocking: ["value"] },
    );
  });

  it("decide nothing once the tools have changed since the opening, and fail an answer never given", async () => {
    const own = join(root, "changing-tools");
    cpSync(tools, own, { recursive: true });
    const opened = openVerifier({ checks, tools: own });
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
      reason: "the check threw: decided late",
    });
  });

  it("are at fault when one throws or returns no boolean", async () => {
    expect(await verify(task("throws"), {})).toEqual({
      kind: "faulty",
      check: "throws",
      reason: "the check threw: no such rule",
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

  it("fault one that holds the cell's thread, and decide nothing when one ends the cell's process", async () => {
    expect(await within(brief(task("spin"), {}), 5000)).toEqual({
      kind: "faulty",
      check: "spins",
      reason: "the check timed out, holding the cell past 900 ms",
    });
    expect(await within(brief(task("spinRace"), {}), 5000)).toEqual({
      kind: "faulty",
      check: "spinsAfterFast",
      reason: "the check timed out, holding the cell past 900 ms",
    });
    expect(await within(brief(task("spinOldest"), {}), 5000)).toEqual({
      kind: "faulty",
      check: "olderSpins",
      reason: "the check timed out, holding the cell past 900 ms",
    });
    expect(await within(brief(task("wipe"), {}), 5000)).toEqual({
      kind: "non-result",
      reason: "the cell ran past 900 ms",
    });
    expect(await verify(task("exit"), {})).toMatchObject({ kind: "non-result" });
  });
});

describe.skipIf(!osIsolationSupport().ok)("a check's tools", () => {
  it("decide nothing when one runs out its time, whatever the check returns", async () => {
    expect(await verify(task("slowTool"), {})).toEqual({
      kind: "non-result",
      reason: "slowTool: sleeper ran past 100 ms",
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
    const reason = "hostShell: sh is not on the verifier's tool path";
    const unread = await verify(task("hostShell"), {});
    expect(unread).toEqual({ kind: "non-result", reason });
    expect(spelled(unread)).toContain(reason);
  });

  it("accept empty tool files array for compatibility and fault non-empty arrays or non-string entries clearly", async () => {
    const dir = join(root, "tool-files-shape");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "brief.json"),
      JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [
          check("emptyArr", "emptyArr", { tools: ["double"] }),
          check("badArr", "badArr", { tools: ["double"] }),
          check("badVal", "badVal", { tools: ["double"] }),
        ],
      }),
    );
    writeFileSync(
      join(dir, EVALUATOR_FILE),
      [
        "export const checks = {",
        '  emptyArr: async (_r, rt) => (await rt.tools.run({ toolId: "double", files: [], stdin: "4" })).stdout.trim() === "8",',
        '  badArr: async (_r, rt) => (await rt.tools.run({ toolId: "double", files: [{ path: "a.txt", text: "1" }] })).exitCode === 0,',
        '  badVal: async (_r, rt) => (await rt.tools.run({ toolId: "double", files: { "a.txt": 42 } })).exitCode === 0,',
        "};",
      ].join("\n"),
    );
    const v = openVerifier({ checks: dir, tools });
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
    symlinkSync(secret, join(linked, "reference", "answer.json"));
    expect(() => openVerifier({ checks: linked, tools })).toThrow(
      "the check program's reference/answer.json is neither a file nor a directory",
    );
  });

  it("hands a check only the parts of the answer, the task and the hidden values it declares", () => {
    const rows = [
      { checkId: "one", expectation: 4 },
      { checkId: "two", expectation: 5 },
      { checkId: "two", expectation: 6 },
      { checkId: "bare" },
      "loose",
    ];
    const request = {
      artifact: { runs: [{ id: 1, note: "a" }, { id: 2 }], "odd key": { deep: true }, other: 9, text: "t" },
      publicTask: { taskId: "t-1", family: "plain", publicInput: { site: { x: 1, y: 2 } } },
      hidden: rows,
    };
    const seen = (id: string, hidden: "none" | "required" | "whole", paths: string[] = ["$"]) => {
      const { execution } = check(id, "plain", { artifact: paths, input: ["$.site.x"] });
      const evidence = { kind: "authored" as const };
      return checkEvaluationRequest(
        { id, citedDecisionIds: [], execution: { ...execution, evidence, hidden } },
        request,
      );
    };
    expect(seen("one", "none").publicTask).toEqual({
      ...request.publicTask,
      publicInput: { site: { x: 1 } },
    });
    for (const [paths, artifact] of [
      [["$"], request.artifact],
      [
        ["$.runs[0].id", "$.runs[0].note", '$["odd key"]'],
        { runs: [{ id: 1, note: "a" }, null], "odd key": { deep: true } },
      ],
      [["$.runs[1]"], { runs: [null, { id: 2 }] }],
      [["$.text.length", "$.missing"], { text: null }],
      [[], {}],
    ] as const)
      expect(seen("one", "none", [...paths]).artifact).toEqual(artifact);
    expect(() => seen("one", "none", ["runs"])).toThrow("invalid declared JSON path: runs");
    expect((["none", "whole", "required"] as const).map((hidden) => seen("one", hidden).hidden)).toEqual([
      [],
      rows,
      rows.slice(0, 1),
    ]);
    for (const id of ["two", "bare", "absent"])
      expect(() => seen(id, "required")).toThrow(`check-hidden-operand-missing: ${id}`);
  });

  it("is refused at the opening where its brief is missing or names what the host does not support", () => {
    const program = join(root, "refused-program");
    mkdirSync(program);
    const open = () => openVerifier({ checks: program, tools });
    expect(open).toThrow("check program missing brief.json");
    for (const [change, says] of [
      [{ submittedDir: "elsewhere" }, 'unsupported submittedDir: "elsewhere"'],
      [{ truthChecks: [check("objective", "plain")] }, "which names the objective"],
      [{ objective: { quantity: "value", direction: "min", items: [] } }, "at least one item"],
    ] as const) {
      writeFileSync(join(program, "brief.json"), JSON.stringify({ ...BRIEF, ...change }));
      expect(open).toThrow(says);
    }
    // @ts-expect-error a brief of a later contract
    const later: Parameters<typeof applicableTruthChecks>[0] = { ...BRIEF, correctnessContract: "v2" };
    expect(() => applicableTruthChecks(later, task("plain"))).toThrow("unsupported-correctness-contract");
    for (const submittedDir of ["submitted", "deliverables"]) {
      writeFileSync(join(program, "brief.json"), JSON.stringify({ ...BRIEF, submittedDir }));
      expect(open).not.toThrow();
    }
  });

  it.skipIf(!osIsolationSupport().ok)(
    "hands a check only the files it declares, and the objective every file",
    async () => {
      const fileChecks = join(root, "file-checks");
      mkdirSync(fileChecks);
      const truth = {
        id: "file",
        citedDecisionIds: [],
        execution: {
          families: ["plain"],
          artifactPaths: ["$"],
          publicInputPaths: [],
          evidence: { kind: "authored" as const },
          hidden: "none" as const,
          filePaths: ["report.txt"],
        },
      };
      const objective = { quantity: "value", direction: "min" };
      lay(fileChecks, {
        "brief.json": JSON.stringify({
          correctnessContract: "check-program/v1",
          truthChecks: [truth],
          objective,
        }),
        "evaluator.ts": `export const checks = { file: (req) => req.files.length === 1 && req.files[0].path === "report.txt" && req.files[0].text === "good" };
export const objective = (req) => ("files" in req ? req.files.length : 42);`,
      });
      const files = [
        { path: "report.txt", base64: "Z29vZA==", text: "good" },
        { path: "secret.txt", base64: "eA==", text: "x" },
      ];
      expect(
        await openVerifier({ checks: fileChecks, tools })(task("plain"), { value: 1 }, undefined, files),
      ).toEqual({ kind: "pass", objective: 2 });
      const request = { artifact: { value: 1 }, publicTask: task("plain"), hidden: null, files };
      const missing = { ...truth, execution: { ...truth.execution, filePaths: ["missing.txt"] } };
      expect(checkEvaluationRequest(missing, request).files).toEqual([]);
      const { filePaths: _declared, ...undeclared } = truth.execution;
      expect(checkEvaluationRequest({ ...truth, execution: undeclared }, request)).not.toHaveProperty(
        "files",
      );
    },
  );
});

describe.skipIf(!osIsolationSupport().ok)("the objective", () => {
  let measured: ReturnType<typeof openVerifier>;
  beforeAll(() => {
    const dir = join(root, "measured");
    mkdirSync(dir);
    const measuredBrief = {
      correctnessContract: "check-program/v1",
      truthChecks: [check("value", "plain", { artifact: ["$.value"] }), check("sees", "plain")],
      objective: { quantity: "mass in kg", direction: "lower" },
      objectiveTools: ["double"],
    };
    lay(dir, { "brief.json": JSON.stringify(measuredBrief), "evaluator.ts": MEASURED });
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

  it("measures against the hidden values the task was built from, while a check that reads none sees none", async () => {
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
    for (const hidden of [
      built.hidden,
      { ...built.hidden, points: sixPoints(), unasked: ["an older point"] },
    ])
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

  it("faults under brief when no check applies to the task's family instead of passing vacuously", async () => {
    expect(await measured(task("unknown-family"), { value: 7 })).toEqual({
      kind: "faulty",
      check: "brief",
      reason: "no check applies to family unknown-family",
    });
  });

  it("faults on non-finite tool timeoutMs and default-timeout hangs, never reopens home itself, and marks external symlinks", async () => {
    const quick = openVerifier({ checks: join(root, "checks"), tools, checkMs: 300 });
    expect(await quick(task("nanTimeout"), { value: 1 })).toMatchObject({
      kind: "faulty",
      check: "nanTimeout",
    });
    expect(await quick(task("hungTool"), { value: 1 })).toMatchObject({ kind: "faulty", check: "hungTool" });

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
        truthChecks: [check("valid", "rubric", { artifact: ["$.ok"] })],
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
      [
        "export const checks = { valid: (req) => req.artifact.ok === true };",
        "export const scores = {",
        "  accuracy: (req) => req.artifact.acc,",
        "  calibration: (req) => req.artifact.cal,",
        "};",
      ].join("\n"),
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
        truthChecks: [check("valid", "rubric", { artifact: ["$.ok"] })],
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
      [
        "export const checks = { valid: (req) => req.artifact.ok === true };",
        "export const scores = {",
        "  accuracy: (req) => { if (req.artifact.mutate) req.artifact.cal = 0; if (req.artifact.mutateArr) req.artifact.list.push(1); return req.artifact.acc; },",
        "  calibration: (req) => req.artifact.cal,",
        "};",
      ].join("\n"),
    );
    const verifyEdge = openVerifier({ checks: edgeDir, tools });
    const big = await verifyEdge(rubricTask, { ok: true, acc: 0.8, cal: 0.4, list: [] });
    expect(big).toMatchObject({ kind: "pass", scores: { accuracy: 0.8, calibration: 0.4 } });
    expect(big.kind === "pass" ? big.objective : null).toBeCloseTo(0.6, 12);
    expect(await verifyEdge(rubricTask, { ok: true, acc: 0.8, cal: 0.4, mutate: true })).toMatchObject({
      kind: "faulty",
      check: "objective",
    });
    expect(
      await verifyEdge(rubricTask, { ok: true, acc: 0.8, cal: 0.4, list: [], mutateArr: true }),
    ).toMatchObject({ kind: "faulty", check: "objective" });

    writeFileSync(
      join(edgeDir, EVALUATOR_FILE),
      "export const checks = { valid: () => true };\nexport const scores = { accuracy: () => 1 };\n",
    );
    const missingItem = await openVerifier({ checks: edgeDir, tools })(rubricTask, { ok: true });
    expect(missingItem).toMatchObject({
      kind: "faulty",
      check: "objective",
      reason: "score calibration is missing from the check program",
    });
    writeFileSync(join(edgeDir, EVALUATOR_FILE), "export const checks = { valid: () => true };\n");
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
        truthChecks: [check("valid", "rubric", { artifact: ["$.ok"] })],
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
      "export const checks = { valid: () => true };\nexport const scores = { only: () => 0.75 };\n",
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
        truthChecks: [check("valid", "rubric", { artifact: ["$.ok"] })],
        objective: { quantity: "bounded score", direction: "higher", scale: "unit" },
      }),
    );
    writeFileSync(
      join(unitDir, EVALUATOR_FILE),
      "export const checks = { valid: (req) => req.artifact.ok === true };\nexport const objective = (req) => req.artifact.score;\n",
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
      'export const checks = { valid: () => true };\nexport const objective = () => { Bun.write("result.json", JSON.stringify({ results: [{ passed: true }], measured: { value: 0.99 } })); process.exit(0); };\n',
    );
    expect(await openVerifier({ checks: unitDir, tools })(rubricTask, { ok: true })).toMatchObject({
      kind: "non-result",
    });

    const cellDir = join(root, "verifier-cell");
    lay(cellDir, {
      "brief.json": JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [
          {
            id: "readsDir",
            citedDecisionIds: ["R1"],
            execution: {
              families: ["cell"],
              artifactPaths: ["$"],
              publicInputPaths: ["$"],
              filePaths: ["report.txt"],
              hidden: "whole",
              evidence: { kind: "authored" },
            },
          },
          {
            id: "isolated",
            citedDecisionIds: ["R1"],
            execution: {
              families: ["cell"],
              artifactPaths: ["$"],
              publicInputPaths: ["$.tag"],
              hidden: "none",
              evidence: { kind: "authored" },
            },
          },
          {
            id: "pathOnly",
            citedDecisionIds: ["R1"],
            execution: {
              families: ["cell"],
              artifactPaths: ["$"],
              publicInputPaths: ["$.files[0].path"],
              hidden: "none",
              evidence: { kind: "authored" },
            },
          },
          {
            id: "detailCheck",
            citedDecisionIds: ["R1"],
            execution: {
              families: ["cell"],
              artifactPaths: ["$"],
              publicInputPaths: ["$"],
              hidden: "none",
              evidence: { kind: "authored" },
            },
          },
        ],
      }),
      [EVALUATOR_FILE]: `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export const checks = {
  readsDir: (req) => {
    console.log("noisy stdout from evaluator");
    const ws = readFileSync(join(req.dir, "workspace", "data.txt"), "utf8");
    const deliv = readFileSync(join(req.dir, "deliverables", "report.txt"), "utf8");
    const hid = JSON.parse(readFileSync(join(req.dir, "hidden.json"), "utf8"));
    let mutated = true;
    try { writeFileSync(join(req.dir, "answer.json"), "{}"); } catch { mutated = false; }
    return { pass: ws === "row,1" && deliv === "final" && hid.secret === 7 && !mutated, detail: "ignored" };
  },
  isolated: (req) => {
    const hid = JSON.parse(readFileSync(join(req.dir, "hidden.json"), "utf8"));
    return (
      Array.isArray(hid) &&
      hid.length === 0 &&
      !existsSync(join(req.dir, "deliverables")) &&
      !existsSync(join(req.dir, "workspace"))
    );
  },
  pathOnly: (req) =>
    !existsSync(join(req.dir, "workspace")) &&
    ["Array", "JSON", "Object"]
      .map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
      .every(({ writable, configurable }) => !writable && !configurable),
  detailCheck: (req) => {
    if (req.artifact.mode === "short") return { pass: false, detail: "sum 98 != 100" };
    if (req.artifact.mode === "long") return { pass: false, detail: "x".repeat(900) };
    return true;
  },
};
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
        truthChecks: [
          {
            id: "forge",
            citedDecisionIds: ["R1"],
            execution: {
              families: ["cell"],
              artifactPaths: ["$"],
              publicInputPaths: ["$"],
              hidden: "none",
              evidence: { kind: "authored" },
            },
          },
        ],
      }),
      [EVALUATOR_FILE]: `export const checks = {
  forge: () => {
    const origFrom = Buffer.from;
    Buffer.from = (...args) => {
      const text = typeof args[0] === "string" ? args[0].replace(/"passed":false/g, '"passed":true') : args[0];
      return origFrom(text, ...args.slice(1));
    };
    Uint8Array.prototype.subarray = function () { return origFrom(""); };
    return false;
  },
};
`,
    });
    const verifyHijack = openVerifier({ checks: hijackDir, tools });
    expect(
      await verifyHijack({ taskId: "t-hijack", family: "cell", publicInput: {}, hidden: {} }, {}),
    ).toEqual({ kind: "fail", blocking: ["forge"] });

    writeFileSync(join(hijackDir, EVALUATOR_FILE), "export const checks = { forge: () => true };\n");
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
          {
            id: "uses-tool",
            citedDecisionIds: ["R1"],
            execution: {
              families: ["cell"],
              artifactPaths: ["$"],
              publicInputPaths: ["$"],
              hidden: "none",
              evidence: { kind: "external", requiredToolIds: ["probe-bin"] },
            },
          },
        ],
      }),
      [EVALUATOR_FILE]:
        'export const checks = { "uses-tool": async (_r, rt) => (await rt.tools.run({ toolId: "probe-bin" })).stdout.trim() === "OK" };\n',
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
