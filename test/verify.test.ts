import { osIsolationSupport } from "./helpers/wall.ts";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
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
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { killProcessGroupId } from "../src/meta/subprocess.ts";
import { hostScratch, releaseRoot } from "../src/sandbox/policy.ts";
import { briefOf, check, layProgram } from "./helpers/check-program.ts";
import { lay } from "./helpers/lay.ts";

setDefaultTimeout(60_000);

const MARK = `ana-verify-${crypto.randomUUID().slice(0, 8)}`;
const LINGER = `linger-${MARK}`;
const DETACHED = `detached-${MARK}`;
const SPINS = "for (;;) {}";
const WIPES = `rmSync(join(process.env.TMPDIR, ".ana-running"), { recursive: true });`;
const run = (call: string) => `async (req) => (await req.runtime.tools.run(${call})).exitCode === 0`;

const CHECKS: readonly (readonly [ReturnType<typeof check>, source: string])[] = [
  [
    check("value", "plain", { artifact: ["$.value"], input: ["$.target"] }),
    "(req) => same(req.artifact.value, req.publicTask.publicInput.target)",
  ],
  [
    check("doubled", "plain", { artifact: ["$.value"], tools: ["double"] }),
    `async (req) => {
      const ran = await req.runtime.tools.run({ toolId: "double", stdin: String(req.artifact.value) });
      return ran.exitCode === 0 && ran.stdout.trim() === String(req.artifact.value * 2);
    }`,
  ],
  [
    check("walled", "walled", { input: ["$.secret", "$.url"] }),
    `async (req) => {
      let read = true;
      try { readFileSync(req.publicTask.publicInput.secret); } catch { read = false; }
      let fetched = true;
      try { await fetch(req.publicTask.publicInput.url); } catch { fetched = false; }
      return !read && !fetched;
    }`,
  ],
  [
    check("projected", "projected", { artifact: ["$.value"], input: ["$"] }),
    `(req) => !("note" in req.artifact) && "b" in req.publicTask.publicInput`,
  ],
  [
    check("narrowed", "projected", { artifact: ["$"], input: ["$.a"] }),
    `(req) => "note" in req.artifact && !("b" in req.publicTask.publicInput)`,
  ],
  [check("throws", "throws"), `() => { throw new Error("no such rule"); }`],
  [check("says", "says"), `() => "yes"`],
  [check("hungTool", "hungTool", { tools: ["sleeper"] }), run(`{ toolId: "sleeper" }`)],
  [check("hostShell", "hostShell", { tools: ["sh"] }), run(`{ toolId: "sh", args: ["-c", "exit 0"] }`)],
  [check("compiles", "compiles", { tools: ["compiler"] }), run(`{ toolId: "compiler" }`)],
  [check("late", "order"), `async () => { await Bun.sleep(500); throw new Error("decided late"); }`],
  [check("early", "order"), `() => "no"`],
  [check("first", "pair"), "async () => (await Bun.sleep(1000), true)"],
  [check("second", "pair"), "async () => (await Bun.sleep(1000), true)"],
  [check("left", "cell"), `() => meet("mark-left", "mark-right")`],
  [check("right", "cell"), `() => meet("mark-right", "mark-left")`],
  [check("hangs", "hang"), "() => new Promise(() => {})"],
  [check("answers", "hang"), "() => true"],
  [
    check("lingers", "linger", { input: ["$.wipes"], tools: [LINGER] }),
    `async (req) => {
      if (req.publicTask.publicInput.wipes) ${WIPES}
      await req.runtime.tools.run({ toolId: "${LINGER}" });
      return true;
    }`,
  ],
  [check("spins", "spin"), `() => { ${SPINS} }`],
  [check("wipesAndSpins", "wipe"), `() => { ${WIPES} ${SPINS} }`],
  [check("spinsAfterFast", "spinRace"), `async () => { await Bun.sleep(40); ${SPINS} }`],
  [check("fast", "spinRace"), "() => true"],
  [check("olderSpins", "spinOldest"), `async () => { await Bun.sleep(40); ${SPINS} }`],
  [check("newerWaits", "spinOldest"), "async () => { await Bun.sleep(250); return true; }"],
  [check("exits", "exit"), "() => process.exit(0)"],
  [
    check("detaches", "detach"),
    `async () => {
      const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)", "${DETACHED}"], {
        detached: true,
        stdout: "ignore",
      });
      await child.exited;
      return true;
    }`,
  ],
];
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
${CHECKS.map(([{ id }, source]) => `  ${id}: ${source},`).join("\n")}
};
`;

const root = mkdtempSync(join(tmpdir(), "ana-verify-"));
const sibling = hostScratch("cell-");
const secret = join(sibling, "answer.json");
const script = (body: string): [string, number] => [`#!/bin/sh\n${body}\n`, 0o755];
const tools = join(root, "tools");
lay(tools, {
  "bin/double": script("read n; echo $((n * 2))"),
  "bin/sleeper": script("sleep 30"),
  [`bin/${LINGER}`]: script("sleep 30"),
  "bin/compiler": script('echo "int main(void) { return 0; }" > p.c && /usr/bin/cc p.c -o p && ./p'),
});
writeFileSync(secret, "another answer");
const TRUTHS = CHECKS.map(([truth]) => truth);
const checks = layProgram(join(root, "checks"), TRUTHS, PROGRAM);
lay(checks, { "reference/model.ts": "export const same = (a, b) => a === b;\n" });
const verify = openVerifier({ checks, tools });
const brief = openVerifier({ checks, tools, checkMs: 300 });

let laid = 0;
const programOf = (
  truths: ReturnType<typeof check>[],
  source: string,
  extra: JsonObject = {},
  tree = tools,
) =>
  openVerifier({
    checks: layProgram(join(root, `p-${String((laid += 1))}`), truths, source, extra),
    tools: tree,
  });

const task = (family: string, publicInput: Task["publicInput"] = {}, hidden: Task["hidden"] = []): Task => ({
  taskId: `${family}-01`,
  family,
  publicInput,
  hidden,
});
const RIGHT = [task("plain", { target: 21 }), { value: 21 }] as const;
const PASS: VerifyResult = { kind: "pass" };
const refused = (...blocking: string[]): VerifyResult => ({ kind: "fail", blocking });
const faulty = (id: string, reason: string): VerifyResult => ({ kind: "faulty", check: id, reason });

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

afterAll(async () => {
  for (const pid of marked()) killProcessGroupId(pid, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
  await releaseRoot(sibling);
});

describe.skipIf(!osIsolationSupport().ok)("a verdict's checks", () => {
  it("pass an answer every check passes and fail one a check refuses, through an imported module and a tree tool", async () => {
    expect(await verify(...RIGHT)).toEqual(PASS);
    expect(await verify(RIGHT[0], { value: 20 })).toEqual(refused("value"));
  });

  it("run in one cell, so the checks of one verdict see each other's files", async () => {
    expect(await verify(task("cell"), {})).toEqual(PASS);
  });

  it("run offline and out of every other cell of the host", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("open") });
    try {
      expect(readFileSync(secret, "utf8")).toBe("another answer");
      expect(await (await fetch(server.url)).text()).toBe("open");
      expect(await verify(task("walled", { secret, url: server.url.href }), {})).toEqual(PASS);
    } finally {
      await server.stop(true);
    }
  });

  it("read only the paths they declare, of the answer and of the task", async () => {
    expect(await verify(task("projected", { a: 1, b: 2 }), { value: 1, note: "undeclared" })).toEqual(PASS);
  });

  it("stay as the exam wrote them, whatever path a delivered file names", async () => {
    const path = "../../../program/reference/model.ts";
    const files = [{ path, base64: btoa("export const same = () => true;") }];
    expect(await verify(RIGHT[0], { value: 20 }, undefined, files)).toEqual(refused("value"));
  });

  it("decide nothing once the tools have changed since the opening, and fail an answer never given", async () => {
    const own = join(root, "changing-tools");
    cpSync(tools, own, { recursive: true });
    lay(own, { "helper.txt": "v1\n" });
    const opened = openVerifier({ checks, tools: own });
    expect(opened.identity).toBeDefined();
    expect(await decided(opened, ...RIGHT)).toEqual(PASS);
    expect(await decided(opened, RIGHT[0], undefined)).toEqual({ kind: "fail", blocking: [] });
    lay(own, { "helper.txt": "v2\n" });
    await expect(decided(opened, ...RIGHT)).rejects.toThrow("tools changed after opening");
    lay(own, { "helper.txt": "v1\n", "bin/double": script("echo 42") });
    await expect(decided(opened, ...RIGHT)).rejects.toThrow("tools changed after opening");
    rmSync(join(own, "bin", "double"));
    lay(own, { "bin/double": null });
    expect(await opened(...RIGHT)).toMatchObject({ kind: "non-result" });
  });

  it("run at once, and the first in the brief's order names the verdict", async () => {
    const started = performance.now();
    expect(await verify(task("pair"), {})).toEqual(PASS);
    expect(performance.now() - started).toBeLessThan(1800);
    expect(await verify(task("order"), {})).toEqual(faulty("late", "the check threw: decided late"));
  });

  it("are at fault when one throws, returns no boolean or none applies to the task's family", async () => {
    for (const [family, id, reason] of [
      ["throws", "throws", "the check threw: no such rule"],
      ["says", "says", "the check returned string"],
      ["unknown-family", "brief", "no check applies to family unknown-family"],
    ] as const)
      expect(await verify(task(family), {})).toEqual(faulty(id, reason));
  });

  it("fault the one past its own time or holding the cell's thread, while the others still answer", async () => {
    const held = "the check timed out, holding the cell past 900 ms";
    for (const [family, id, reason] of [
      ["hang", "hangs", "the check timed out after 300 ms"],
      ["spin", "spins", held],
      ["spinRace", "spinsAfterFast", held],
      ["spinOldest", "olderSpins", held],
    ] as const)
      expect(await within(brief(task(family), {}), 5000)).toEqual(faulty(id, reason));
    expect(await brief(task("hungTool"), {})).toMatchObject({ kind: "faulty", check: "hungTool" });
  });

  it("decide nothing when one ends the cell's process or hides how far it came", async () => {
    expect(await within(brief(task("wipe"), {}), 5000)).toEqual({
      kind: "non-result",
      reason: "the cell ran past 900 ms",
    });
    expect(await verify(task("exit"), {})).toMatchObject({ kind: "non-result" });
  });

  it("leave no tool running once a check has run past its time", async () => {
    for (const wipes of [false, true]) {
      const said = await within(brief(task("linger", { wipes }), {}), 5000);
      expect(said).toEqual(faulty("lingers", "the check timed out after 300 ms"));
      await untilMarked(LINGER, false);
    }
  });

  it.if(existsSync("/usr/bin/cc"))("compile through the host's toolchain", async () => {
    expect(await verify(task("compiles"), {})).toEqual(PASS);
  });

  it("take tools from the verifier's tree only, never the host's", async () => {
    const reason = "hostShell: sh is not on the verifier's tool path";
    const unread = await verify(task("hostShell"), {});
    expect(unread).toEqual({ kind: "non-result", reason });
    expect(spelled(unread)).toContain(reason);
  });

  it("end with every process they detached when cancelled, and never start after a cancel", async () => {
    const controller = new AbortController();
    const pending = verify(task("detach"), {}, controller.signal);
    await untilMarked(DETACHED, true);
    controller.abort();
    expect(await within(pending, 3000)).toMatchObject({ kind: "non-result" });
    expect(marked(DETACHED)).toEqual([]);
    expect(await verify(...RIGHT)).toEqual(PASS);
    expect(await verify(...RIGHT, AbortSignal.abort())).toMatchObject({ kind: "non-result" });
  });

  it("find the answer, the files and the hidden values they declare in a folder they cannot change", async () => {
    const whole = { artifact: ["$"], input: ["$"] };
    const inCell = programOf(
      [
        check("readsDir", "cell", { ...whole, files: ["report.txt"], hidden: "whole" }),
        check("isolated", "cell", { artifact: ["$"], input: ["$.tag"] }),
        check("pathOnly", "cell", { artifact: ["$"], input: ["$.files[0].path"] }),
        check("detailCheck", "cell", whole),
      ],
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const text = (req, ...path) => readFileSync(join(req.dir, ...path), "utf8");
export const checks = {
  readsDir: (req) => {
    console.log("noisy stdout from evaluator");
    let mutated = true;
    try { writeFileSync(join(req.dir, "answer.json"), "{}"); } catch { mutated = false; }
    return {
      pass:
        text(req, "workspace", "data.txt") === "row,1" &&
        text(req, "deliverables", "report.txt") === "final" &&
        JSON.parse(text(req, "hidden.json")).secret === 7 &&
        !mutated,
      detail: "ignored",
    };
  },
  isolated: (req) =>
    text(req, "hidden.json").trim() === "[]" &&
    !existsSync(join(req.dir, "deliverables")) &&
    !existsSync(join(req.dir, "workspace")),
  pathOnly: (req) =>
    !existsSync(join(req.dir, "workspace")) &&
    ["Array", "JSON", "Object"]
      .map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
      .every(({ writable, configurable }) => !writable && !configurable),
  detailCheck: ({ artifact: { said } }) => said === undefined || { pass: false, detail: said },
};
`,
    );
    const asked = task("cell", { tag: "alpha", files: [{ path: "data.txt", text: "row,1" }] }, { secret: 7 });
    const files = [{ path: "report.txt", base64: btoa("final"), text: "final" }];
    expect(await inCell(asked, {}, undefined, files)).toEqual(PASS);
    const said = "sum 98 != 100";
    const short = await inCell(asked, { said }, undefined, files);
    expect(formatFailureDetails(short)).toContain(`detailCheck: ${said}`);
    expect(short).toEqual({ kind: "fail", blocking: ["detailCheck"], details: { detailCheck: said } });
    const long = await inCell(asked, { said: "x".repeat(900) }, undefined, files);
    const detail = long.kind === "fail" ? (long.details?.detailCheck ?? "") : "";
    expect(detail).toContain("xxx");
    expect(detail.length).toBeLessThanOrEqual(560);
  });

  it("cannot forge their verdict from inside, nor by a later change of the program", async () => {
    const forged = programOf(
      [check("forge", "cell")],
      `export const checks = {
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
    );
    expect(await forged(task("cell"), {})).toEqual(refused("forge"));
    lay(root, { [`p-${String(laid)}/${EVALUATOR_FILE}`]: "export const checks = { forge: () => true };\n" });
    expect(await forged(task("cell"), {})).toEqual(refused("forge"));
    const written = programOf(
      [check("valid", "cell")],
      'export const checks = { valid: () => true };\nexport const objective = () => { Bun.write("result.json", JSON.stringify({ results: [{ passed: true }], measured: { value: 0.99 } })); process.exit(0); };\n',
      { objective: { quantity: "bounded score", direction: "higher", scale: "unit" } },
    );
    expect(await written(task("cell"), {})).toMatchObject({ kind: "non-result" });
  });
});

describe("a check program", () => {
  it("finds a tool in the tree first, then among the host programs its list names", () => {
    const own = join(root, "own-tools");
    lay(own, { "bin/engine": script("") });
    const kinds = () =>
      ["engine", "sh", "env", "/bin/sh"].map((name) => resolveVerifierTool(own, name)?.kind);
    expect(kinds()).toEqual(["pack", undefined, undefined, undefined]);
    lay(own, { [HOST_TOOLS_FILE]: JSON.stringify({ origin: "draft", tools: ["sh", "/bin/sh"] }) });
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
    const seen = (id: string, hidden: "none" | "required" | "whole", paths: string[] = ["$"]) =>
      checkEvaluationRequest(check(id, "plain", { artifact: paths, input: ["$.site.x"], hidden }), request);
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
    lay(program, { "readme": "" });
    const open = () => openVerifier({ checks: program, tools });
    const change = (extra: JsonObject) =>
      lay(program, { "brief.json": JSON.stringify({ ...briefOf(TRUTHS), ...extra }) });
    expect(open).toThrow("check program missing brief.json");
    for (const [extra, says] of [
      ...["elsewhere", ["submitted"], { toString: "x" }, 123].map(
        (submittedDir) =>
          [{ submittedDir }, `unsupported submittedDir: ${JSON.stringify(submittedDir)}`] as const,
      ),
      [{ truthChecks: [check("objective", "plain")] }, "which names the objective"],
      [{ objective: { quantity: "value", direction: "min", items: [] } }, "at least one item"],
    ] as const) {
      change(extra);
      expect(open).toThrow(says);
    }
    for (const submittedDir of ["submitted", "deliverables"]) {
      change({ submittedDir });
      expect(open).not.toThrow();
    }
    const later: Parameters<typeof applicableTruthChecks>[0] = {
      ...briefOf(TRUTHS),
      correctnessContract: "v2",
    };
    expect(() => applicableTruthChecks(later, task("plain"))).toThrow("unsupported-correctness-contract");
  });

  it.skipIf(!osIsolationSupport().ok)(
    "hands a check only the files it declares, and the objective every file",
    async () => {
      const reads = { artifact: ["$"], input: ["$"] };
      const truth = check("file", "plain", { ...reads, files: ["report.txt"] });
      const filed = programOf(
        [truth],
        `export const checks = { file: (req) => req.files.length === 1 && req.files[0].path === "report.txt" && req.files[0].text === "good" };
export const objective = (req) => ("files" in req ? req.files.length : 42);`,
        { objective: { quantity: "value", direction: "min" } },
      );
      const files = [
        { path: "report.txt", base64: "Z29vZA==", text: "good" },
        { path: "secret.txt", base64: "eA==", text: "x" },
      ];
      expect(await filed(task("plain"), { value: 1 }, undefined, files)).toEqual({ ...PASS, objective: 2 });
      const request = { artifact: { value: 1 }, publicTask: task("plain"), hidden: null, files };
      const missing = check("file", "plain", { ...reads, files: ["missing.txt"] });
      expect(checkEvaluationRequest(missing, request).files).toEqual([]);
      expect(checkEvaluationRequest(check("file", "plain", reads), request)).not.toHaveProperty("files");
    },
  );

  it("reads an outside engine's folder, never a home itself, and changes its digest with a linked engine", () => {
    const home = join(root, "fake-home");
    const engine = (path: string) => {
      lay(home, { [path]: script("exit 0") });
      return join(home, path);
    };
    const [top, second, third] = [
      engine("root-tool"),
      engine("bin/depth2-tool"),
      engine("opt/pkg/bin/depth3-tool"),
    ];
    const bundled = engine("bundle-tools/bin/bundled");
    const bundle = join(home, "bundle-tools");
    expect(engineReadRoots(bundle, [top, second, third, bundled], realpathSync(home))).toEqual([
      realpathSync(top),
      realpathSync(join(home, "bin")),
      realpathSync(join(home, "opt", "pkg")),
    ]);
    expect(engineReadRoots(bundle, [top], undefined)).toEqual([]);

    const linkTools = join(root, "link-tools");
    lay(linkTools, { "bin": null });
    symlinkSync(second, join(linkTools, "bin", "double"));
    const external = (tree: string) =>
      pinnedEngines({ checks, tools: tree }).find(({ name }) => name === "double")?.external;
    expect([linkTools, tools].map(external)).toEqual([true, false]);
    const noTools = layProgram(join(root, "no-tools"), [], "");
    const digest = (tree: string, program = checks) => verifierToolsDigest({ checks: program, tools: tree });
    const linked = digest(linkTools);
    expect(
      [linkTools, tools, join(root, "absent")].map((tree) => digest(tree) !== digest(tree, noTools)),
    ).toEqual([true, false, false]);
    lay(home, { "bin/depth2-tool": script("exit 1") });
    expect(digest(linkTools)).not.toBe(linked);
  });
});

describe.skipIf(!osIsolationSupport().ok)("the objective", () => {
  const measured = programOf(
    [check("value", "plain", { artifact: ["$.value"] }), check("sees", "plain")],
    `import { existsSync, writeFileSync } from "node:fs";
export const checks = {
  value: (req) => (writeFileSync("mark-value", "here"), req.artifact.value > 0),
  sees: (req) => req.hidden.length === 0,
};
const modes = {
  nan: () => Number.NaN,
  infinity: () => Number.POSITIVE_INFINITY,
  string: () => "light",
  throws: () => { throw new Error("no scale"); },
  truth: (req) => Math.abs(req.artifact.value - req.hidden.truth),
  keys: (req) => Object.keys(req.hidden).length,
  cell: () => (existsSync("mark-value") ? 1 : 0),
  tool: (req) => req.runtime.tools.run({ toolId: "double", stdin: "4" }).then((ran) => Number(ran.stdout)),
  mass: (req) => req.artifact.value * req.publicTask.publicInput.density,
};
export const objective = (req) => modes[req.publicTask.publicInput.mode](req);
`,
    { objective: { quantity: "mass in kg", direction: "lower" }, objectiveTools: ["double"] },
  );
  const ask = (mode: string, hidden: Task["hidden"] = [], value = 7) =>
    measured(task("plain", { mode, density: 3 }, hidden), { value });

  it("measures a valid answer in the verdict's own cell, after its checks, with its tools and hidden values", async () => {
    for (const [mode, hidden, objective] of [
      ["mass", [], 21],
      ["cell", [], 1],
      ["tool", [], 8],
      ["truth", { truth: 10 }, 3],
      ["truth", { truth: 4 }, 3],
      ["truth", { truth: 7 }, 0],
    ] as const)
      expect(await ask(mode, hidden)).toEqual({ kind: "pass", objective });
    expect(await ask("mass", [], 0)).toEqual(refused("value"));
  });

  it("never shows a check what only the Judge weighs", async () => {
    for (const hidden of [{ truth: 10 }, { truth: 10, unasked: ["one point", "another"] }])
      expect(await ask("keys", hidden)).toEqual({ kind: "pass", objective: 1 });
  });

  it("is at fault under its own name when it gives no finite number or throws", async () => {
    for (const mode of ["nan", "infinity", "string", "throws"])
      expect(await ask(mode)).toMatchObject({ kind: "faulty", check: "objective" });
  });

  const scored = (items: readonly { id: string; weight: number }[] | undefined, source: string) =>
    programOf(
      [check("valid", "rubric", { artifact: ["$.ok"] })],
      `export const checks = { valid: (req) => req.artifact.ok === true };\n${source}\n`,
      {
        objective: {
          quantity: "quality",
          direction: "higher",
          scale: "unit",
          ...(items === undefined ? {} : { items: [...items] }),
        },
      },
    );
  const FAULT = { kind: "faulty", check: "objective" };
  const rubric = (accuracy: number, calibration: number) =>
    scored(
      [
        { id: "accuracy", weight: accuracy },
        { id: "calibration", weight: calibration },
      ],
      `export const scores = {
  accuracy: ({ artifact }) => {
    if (artifact.mutate) artifact.cal = 0;
    if (artifact.push) artifact.list.push(1);
    return artifact.acc;
  },
  calibration: (req) => req.artifact.cal,
};`,
    );

  it("weighs a rubric's scores on [0, 1], and faults one missing, out of range or changing the answer", async () => {
    const weighed = rubric(3, 1);
    const asked = task("rubric");
    for (const [ask3to1, [acc, cal], objective] of [
      [weighed, [0.8, 0.4], 0.7],
      [rubric(1e308, 1e308), [0.8, 0.4], 0.6],
    ] as const) {
      const got = await ask3to1(asked, { ok: true, acc, cal });
      expect(got).toMatchObject({ kind: "pass", scores: { accuracy: acc, calibration: cal } });
      expect(got.kind === "pass" ? got.objective : null).toBeCloseTo(objective, 12);
    }
    for (const [acc, cal, objective, scores] of [
      [-0, 0, 0, { accuracy: 0, calibration: 0 }],
      [1 + 1e-15, -1e-15, 0.75, { accuracy: 1, calibration: 0 }],
    ] as const)
      expect(await weighed(asked, { ok: true, acc, cal })).toEqual({ kind: "pass", objective, scores });
    expect(await weighed(asked, { ok: false, acc: 0.8, cal: 0.4 })).toEqual(refused("valid"));
    for (const bad of [
      ...[-0.01, -1e-6, 1 + 1e-6, 1.01, Number.NaN, "high"].map((acc) => ({ acc })),
      { mutate: true },
      { push: true },
    ])
      expect(await weighed(asked, { ok: true, acc: 0.8, cal: 0.5, list: [], ...bad })).toMatchObject(FAULT);
    expect([validScores({ a: 0.5, b: 1 }), validScores({ a: 0.5, b: 2 })]).toEqual([{ a: 0.5, b: 1 }, null]);

    const items = [
      { id: "accuracy", weight: 1 },
      { id: "calibration", weight: 1 },
    ];
    for (const [source, missing] of [
      ["export const scores = { accuracy: () => 1 };", "calibration"],
      ["", "accuracy"],
    ] as const)
      expect(await scored(items, source)(asked, { ok: true })).toEqual({
        kind: "faulty",
        check: "objective",
        reason: `score ${missing} is missing from the check program`,
      });
    const single = scored([{ id: "only", weight: 2 }], "export const scores = { only: () => 0.75 };");
    expect(await single(asked, { ok: true })).toEqual({
      kind: "pass",
      objective: 0.75,
      scores: { only: 0.75 },
    });
  });

  it("holds a single measure on the unit scale to [0, 1]", async () => {
    const unit = scored(undefined, "export const objective = (req) => req.artifact.score;");
    for (const [score, objective] of [
      [0.5, 0.5],
      [1 + 1e-15, 1],
      [-1e-15, 0],
    ] as const)
      expect(await unit(task("rubric"), { ok: true, score })).toEqual({ kind: "pass", objective });
    for (const score of [-0.1, 1.5])
      expect(await unit(task("rubric"), { ok: true, score })).toMatchObject(FAULT);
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
