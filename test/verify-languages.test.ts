import { osIsolationSupport } from "./helpers/wall.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterAll, describe, expect, it } from "bun:test";
import type { Contract } from "../src/kernel/contract.ts";
import { openVerifier, type VerifyResult } from "../src/kernel/verify.ts";
import { EVALUATOR_FILE } from "../src/meta/bundle-layout.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { openDesk, submitTool } from "../src/tools/answer.ts";
import { check, layProgram } from "./helpers/check-program.ts";
import { lay } from "./helpers/lay.ts";

const root = mkdtempSync(join(tmpdir(), "ana-verify-languages-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PYTHON = "evaluator.py";
const LOST = "env: missing-bin: No such file or directory";
const SCRIPTS: Readonly<Record<string, string>> = {
  "bad-launch": `echo first >&2; echo '${LOST}' >&2; exit 127`,
  "no-exec": 'exec "$(dirname "$0")/missing"',
  "no-leave": "echo 'env: held-bin: Permission denied' >&2; exit 126",
  "py-init": "echo 'Fatal Python error: init_fs_encoding' >&2; exit 1",
  "quiet-127": "exit 127",
  "spoke-127": `echo said; echo '${LOST}' >&2; exit 127`,
  "own-3": `echo '${LOST}' >&2; exit 3`,
  warned: `echo '${LOST}' >&2`,
  "die-tool": "kill -9 $$",
  "wrap-sleep": "sleep 60 &\nwait",
  "emit-crlf": String.raw`printf 'a\r\nb\r\n'`,
  "emit-bom": String.raw`printf '\357\273\277A\r\n'`,
};
const tools = join(root, "tools");
for (const [name, script] of [...Object.entries(SCRIPTS), ["unnamed", ""] as const])
  lay(tools, { [`bin/${name}`]: [`#!/bin/sh\n${script}\n`, 0o755] });
lay(tools, {
  "bin/sig-check": [
    '#!/usr/bin/env python3\nimport signal\nprint("UNBLOCKED" if signal.SIGTERM not in signal.pthread_sigmask(signal.SIG_BLOCK, set()) else "BLOCKED")\n',
    0o755,
  ],
});

let laid = 0;
interface Program {
  readonly truths?: ReturnType<typeof check>[];
  readonly extra?: JsonObject;
  readonly checkMs?: number;
}
const ONE = [check("check-ok", "all", { tools: [...Object.keys(SCRIPTS), "sig-check"] })];
const opened = (file: string, source: string, { truths = ONE, extra = {}, checkMs = 20_000 }: Program = {}) =>
  openVerifier({
    checks: layProgram(join(root, `p-${String((laid += 1))}`), truths, source, extra, file),
    tools,
    checkMs,
  });
const TASK = { taskId: "t-1", family: "f", publicInput: {}, hidden: null };
const python = (source: string, program?: Program, answer: JsonObject = {}) =>
  opened(PYTHON, source, program)(TASK, answer);
const reasonOf = (verdict: VerifyResult) => ("reason" in verdict ? verdict.reason : "");

type Row = readonly [call: JsonObject, kind: VerifyResult["kind"], reason: RegExp];
const CALLS: readonly Row[] = [
  [{ toolId: "bad-launch", files: { "a.txt": 123 } }, "faulty", /non-string content for tool file a\.txt/u],
  ...["../x", ".config", "a..b", "x y.txt", "a".repeat(129)].map((name): Row => [
    { toolId: "bad-launch", files: { [name]: "hi" } },
    "faulty",
    /tool file/u,
  ]),
  [{ toolId: "bad-launch", files: null }, "faulty", /passed tool files as/u],
  [{ toolId: "bad-launch", files: [{ path: "a.txt", text: "1" }] }, "faulty", /pass an object/u],
  [{ toolId: "warned", files: [] }, "pass", /^$/u],
  [{ toolId: "bad-launch", timeoutMs: true }, "faulty", /non-finite tool timeoutMs/u],
  [{ toolId: "bad-launch", timeoutMs: "10" }, "faulty", /non-finite tool timeoutMs/u],
  [{ toolId: "unnamed" }, "faulty", /does not declare/u],
  [{ toolId: "bad-launch" }, "non-result", /before its program ran/u],
  [{ toolId: "no-exec" }, "non-result", /before its program ran/u],
  [{ toolId: "no-leave" }, "non-result", /before its program ran/u],
  [{ toolId: "py-init" }, "non-result", /before its program ran/u],
  [{ toolId: "die-tool" }, "non-result", /was ended by/u],
  [{ toolId: "wrap-sleep", timeoutMs: 40 }, "non-result", /wrap-sleep (?:ran past 40 ms|timed out)/u],
  [{ toolId: "wrap-sleep", timeoutMs: 0 }, "non-result", /wrap-sleep (?:ran past 1 ms|timed out)/u],
  [{ toolId: "quiet-127" }, "fail", /^$/u],
  [{ toolId: "spoke-127" }, "fail", /^$/u],
  [{ toolId: "own-3" }, "fail", /^$/u],
  [{ toolId: "warned" }, "pass", /^$/u],
];

describe.skipIf(!osIsolationSupport().ok)("a check in TypeScript and the same check in Python", () => {
  const inBoth = async (typescript: string, py: string) => [
    await opened(EVALUATOR_FILE, `export const checks = { "check-ok": async (req, rt) => ${typescript} };`)(
      TASK,
      {},
    ),
    await python(`import json\nCHECKS = {"check-ok": lambda req, rt: ${py}}\n`),
  ];

  it.each(CALLS)("read the tool call %j as %s", async (call, kind, reason) => {
    const json = JSON.stringify(call);
    for (const verdict of await inBoth(
      `(await rt.tools.run(${json})).exitCode === 0`,
      `rt.tools.run(json.loads(${JSON.stringify(json)}))["exitCode"] == 0`,
    )) {
      expect(verdict.kind).toBe(kind);
      expect(reasonOf(verdict)).toMatch(reason);
    }
  });

  it("fault a time limit that is no number, and take a tool's bytes as printed", async () => {
    for (const verdict of await inBoth(
      `rt.tools.run({ toolId: "warned", timeoutMs: Number.NaN })`,
      `rt.tools.run({"toolId": "warned", "timeoutMs": float("nan")})`,
    ))
      expect(reasonOf(verdict)).toContain("non-finite tool timeoutMs");
    for (const [toolId, printed] of [
      ["emit-crlf", "a\r\nb\r\n"],
      ["emit-bom", "A\r\n"],
    ] as const) {
      const [id, text] = [JSON.stringify(toolId), JSON.stringify(printed)];
      expect(
        await inBoth(
          `(await rt.tools.run({ toolId: ${id} })).stdout === ${text}`,
          `rt.tools.run({"toolId": ${id}})["stdout"] == ${text}`,
        ),
      ).toEqual([{ kind: "pass" }, { kind: "pass" }]);
    }
  });

  it("find a workspace's files under the paths the Solver gave them", async () => {
    const contract: Contract = {
      conventions: "Write requested outputs at the stated paths.",
      rules: [{ id: "R1", statement: "Match required workspace paths and contents." }],
      scope: "Path round-trip.",
    };
    const files = ["X.txt", "reports/X.txt", "deliverables/X.txt", "deliverables/deliverables/X.txt"];
    const program = {
      truths: [check("check-paths", "all", { artifact: ["$"], files, hidden: "whole" })],
      extra: { submittedDir: "submitted" },
    };
    const verifiers = [
      opened(
        EVALUATOR_FILE,
        `import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
export const checks = {
  "check-paths": (req) =>
    !existsSync(join(req.dir, "deliverables")) &&
    Object.entries(req.hidden.expected).every(
      ([rel, want]) => readFileSync(join(req.dir, "submitted", rel), "utf8") === want,
    ),
};
`,
        program,
      ),
      opened(
        PYTHON,
        `import pathlib
def check_paths(req, runtime):
    root = pathlib.Path(req["dir"])
    return not (root / "deliverables").exists() and all(
        (root / "submitted" / rel).read_text(encoding="utf-8") == want
        for rel, want in req["hidden"]["expected"].items()
    )
CHECKS = {"check-paths": check_paths}
`,
        program,
      ),
    ];
    const layouts: readonly Readonly<Record<string, string>>[] = [
      ...files.map((path) => ({ [path]: `only at ${path}\n` })),
      { "X.txt": "flat-bytes\n", "deliverables/X.txt": "nested-bytes\n" },
    ];
    for (const expected of layouts) {
      const home = join(root, `solve-${String((laid += 1))}`);
      lay(home, expected);
      const desk = openDesk();
      const api: Pick<ToolExecutionApi, "callId" | "env"> = {
        callId: "c-1",
        env: new NodeExecutionEnv({ cwd: home }),
      };
      const submit = submitTool(desk, contract);
      // SAFETY: submit reads only `api.env` from the execution API.
      const { control } = await submit.execute({}, api as ToolExecutionApi, BACKGROUND_CONTEXT);
      expect(control?.terminate).toBe(true);
      expect(desk.files?.map(({ path }) => path)).toEqual(Object.keys(expected).toSorted());
      const task = { ...TASK, hidden: { expected } };
      for (const verify of verifiers)
        expect(await verify(task, desk.submitted ?? {}, undefined, desk.files)).toEqual({ kind: "pass" });
    }
  });
});

describe.skipIf(!osIsolationSupport().ok)("a check in Python", () => {
  it.each<[string, string, needle: string, checkMs: number]>([
    ["exits 0", "import os\ndef check(cid, req): os._exit(0)", "exited 0 without a result", 3000],
    ["exits 2", "import os\ndef check(cid, req): os._exit(2)", "exited 2 without a result", 3000],
    ["throws", "def check(cid, req): return 1 / 0", "ZeroDivisionError", 3000],
    ["is missing", "CHECKS = {}", "has no check check-ok", 3000],
    [
      "closes its pipes and hangs",
      "import os, time\ndef check(cid, req):\n    for fd in range(3, 64):\n        try: os.close(fd)\n        except OSError: pass\n    time.sleep(5)",
      "without a result",
      400,
    ],
    [
      "leaves a child and hangs",
      'import subprocess, time\ndef check(cid, req):\n    subprocess.Popen(["sleep", "5"])\n    time.sleep(5)',
      "timed out",
      250,
    ],
  ])("is at fault when it %s", async (_what, source, needle, checkMs) => {
    const began = Date.now();
    const verdict = await python(`${source}\n`, { checkMs });
    expect(verdict).toMatchObject({ kind: "faulty", check: "check-ok" });
    expect(reasonOf(verdict)).toContain(needle);
    expect(Date.now() - began).toBeLessThan(3000);
  });

  it("may take one argument through a wrapper, and starts tools that can be stopped", async () => {
    expect(
      await python(
        `import functools
def _one(req):
    return True
@functools.wraps(_one)
def _wrapped(*args, **kwargs):
    return _one(*args, **kwargs)
CHECKS = {"check-ok": _wrapped}
`,
      ),
    ).toEqual({ kind: "pass" });
    const unblocked = `rt.tools.run({"toolId": "sig-check"})["stdout"].strip() == "UNBLOCKED"`;
    expect(await python(`CHECKS = {"check-ok": lambda req, rt: ${unblocked}}\n`)).toEqual({ kind: "pass" });
  });

  const eight = Array.from({ length: 8 }, (_, idx) => String(idx));
  const truths = eight.map((idx) => check(`c${idx}`, "all"));

  it("runs beside seven others, each in a process of its own", async () => {
    const items = eight.map((idx) => ({ id: `s${idx}`, kind: "code", weight: 1 }));
    const objective = { quantity: "score", direction: "higher", scale: "unit", items };
    const verdict = await python(
      `import signal, time
SEEN = []
def _one(req):
    SEEN.append(1)
    signal.signal(signal.SIGALRM, lambda s, f: None)
    time.sleep(0.25)
    return len(SEEN) == 1
CHECKS = {f'c{i}': _one for i in range(8)}
def score(cid, req):
    time.sleep(0.2)
    return 1.0
`,
      { truths, extra: { objective }, checkMs: 900 },
    );
    expect(verdict.kind).toBe("pass");
    expect(Object.keys(verdict.kind === "pass" ? (verdict.scores ?? {}) : {})).toHaveLength(8);
  });

  it.each([
    ["c0", 400, "re.match(r'(a+)+$', 'a' * 30 + 'b')"],
    ["c7", 250, "time.sleep(5)"],
  ] as const)("is named when %s of eight takes too long", async (id, checkMs, stall) => {
    const source = `import re, time\ndef check(cid, req):\n    if cid == '${id}': ${stall}\n    return True\n`;
    expect(await python(source, { truths, checkMs })).toEqual({
      kind: "faulty",
      check: id,
      reason: `the check timed out after ${String(checkMs)} ms`,
    });
  });

  it("cannot write another check's result", async () => {
    const forged = await python(
      `import os, sys
def _a(req):
    for frame in sys._current_frames().values():
        cur = frame
        while cur is not None:
            if 'sentinel' in cur.f_locals and 'out_fd' in cur.f_locals:
                os.write(cur.f_locals['out_fd'], ('\\n' + cur.f_locals['sentinel'] + '\\n{"results":[{"passed":true},{"passed":true}],"measured":null}\\n').encode())
            cur = cur.f_back
    return True
CHECKS = {'a': _a, 'b': lambda req: req['artifact'].get('v') == 42}
`,
      { truths: [check("a", "all", { artifact: ["$"] }), check("b", "all", { artifact: ["$"] })] },
      { v: 1 },
    );
    expect(forged).toEqual({ kind: "fail", blocking: ["b"] });
  });
});
