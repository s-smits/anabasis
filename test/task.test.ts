import { afterAll, describe, expect, it } from "bun:test";
import type { Contract } from "../src/kernel/contract.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import {
  admissionsOf,
  INLINE_INPUT_BYTES,
  opened,
  packageGate,
  publicInputIdentity,
  releasedVersions,
  type TaskPackage,
  taskSets,
  taskStates,
  taskVersion,
} from "../src/kernel/task.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { containing, matching, present } from "./helpers/matchers.ts";

const CONTRACT: Contract = {
  answerFormat: {
    type: "object",
    properties: { depth: { type: "number" }, steel: { type: "string" } },
    required: ["depth"],
    additionalProperties: false,
  },
  conventions: "SI units",
  rules: [
    { id: "span-rule", statement: "The beam spans the gap." },
    { id: "load-rule", statement: "The beam carries the load." },
  ],
  scope: "Simply supported beams.",
};

const root = mkdtempSync(join(tmpdir(), "ana-task-"));
let programs = 0;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function program(families: string[] | "all", cited: string[] | undefined): string {
  programs += 1;
  const dir = join(root, `program-${String(programs)}`);
  mkdirSync(dir);
  const check = {
    id: "spans",
    citedDecisionIds: cited,
    execution: {
      families,
      artifactPaths: ["$"],
      publicInputPaths: ["$"],
      hidden: "none",
      evidence: { kind: "authored" },
    },
  };
  writeFileSync(
    join(dir, "brief.json"),
    JSON.stringify({ correctnessContract: "check-program/v1", truthChecks: [check] }),
  );
  writeFileSync(join(dir, "evaluator.ts"), "export const checks = {};");
  return dir;
}

const checks = program(["beams"], ["span-rule"]);

function pkg(changes: Partial<TaskPackage> = {}): TaskPackage {
  return {
    taskId: "beam-01",
    family: "beams",
    publicInput: { gapM: 4 },
    hidden: [],
    ruleIds: ["span-rule", "load-rule"],
    checks,
    ...changes,
  };
}

describe("the shape check", () => {
  it("changes task identity when a nested checker file changes", () => {
    const versions = ["one", "one", "two"].map((content) => {
      const dir = program(["beams"], ["span-rule"]);
      mkdirSync(join(dir, "reference"));
      writeFileSync(join(dir, "reference", "model.ts"), content);
      return taskVersion(pkg({ checks: dir }));
    });
    expect(versions[0]).toBe(versions[1]);
    expect(versions[2]).not.toBe(versions[0]);
  });

  it("knows a public file by its bytes, however they are written", () => {
    const [plain, encoded, other] = [{ text: "a" }, { base64: "YQ==" }, { text: "b" }].map((held) =>
      publicInputIdentity({ files: [{ path: "in.txt", ...held }] }),
    );
    expect(encoded).toBe(present(plain));
    expect(other).not.toBe(present(plain));
  });

  it("refuses a task that gives a check no hidden value of its own to run on", () => {
    const dir = program(["beams"], ["span-rule"]);
    const brief = parseJsonAs<{ truthChecks: { execution: { hidden?: string } }[] }>(
      readFileSync(join(dir, "brief.json"), "utf8"),
    );
    present(brief.truthChecks[0]).execution.hidden = "required";
    writeFileSync(join(dir, "brief.json"), JSON.stringify(brief));
    expect(packageGate(CONTRACT, pkg({ checks: dir, hidden: [] }))).toMatchObject({
      outcome: "refused",
      reason: containing("check-hidden-operand-missing: spans"),
    });
    expect(packageGate(CONTRACT, pkg({ checks: dir, hidden: { spans: 4 } })).outcome).toBe("refused");
    const served = [{ checkId: "spans", expectation: { depthM: 0.4 } }];
    expect(packageGate(CONTRACT, pkg({ checks: dir, hidden: served }))).toEqual({ outcome: "passed" });
  });

  it("fail-closes invalid packages, malformed or non-array publicInput.files, reserved paths, and oversized inline payloads", () => {
    const blob = "x".repeat(70 * 1024);
    for (const [changes, fact] of [
      [{ publicInput: null }, /inputs/u],
      [{ ruleIds: [] }, /rule ids/u],
      [{ checks: join(root, "nowhere") }, /brief.json/u],
      [{ ruleIds: ["span-rule", "wind-rule"] }, /wind-rule/u],
      [{ checks: program(["columns"], ["span-rule"]) }, /family beams/u],
      [{ checks: program("all", []) }, /spans.*rule/u],
      [{ checks: program("all", undefined) }, /spans.*rule/u],
      [{ ruleIds: ["load-rule"] }, /spans.*span-rule/u],
      [{ publicInput: { gapM: 4, files: { "in.csv": "a,b\n" } } }, /publicInput\.files must be an array/u],
      [{ publicInput: { gapM: 4, files: "in.csv" } }, /publicInput\.files must be an array/u],
      [{ publicInput: { gapM: 4, files: [{ text: "no-path" }] } }, /invalid path or unreadable content/u],
      [{ publicInput: { gapM: 4, files: [null] } }, /invalid path or unreadable content/u],
      [
        { publicInput: { gapM: 4, files: [{ path: "in.csv", content: "a,b\n" }] } },
        /text, base64, or entries/u,
      ],
      [{ publicInput: { gapM: 4, files: [{ path: "in.csv" }] } }, /text, base64, or entries/u],
      [
        {
          publicInput: {
            gapM: 4,
            files: [
              { path: "in.csv", text: "a" },
              { path: "public/files/load.csv", text: "b" },
            ],
          },
        },
        /load\.csv repeats public\/files\//u,
      ],
      [
        { publicInput: { gapM: 4, files: [{ path: "in.csv", text: { from_file: "parts/in.csv" } }] } },
        /unresolved from_file/u,
      ],
      [{ hidden: { ref: { from_file: "parts/ref.json" } } }, /unresolved from_file/u],
      [
        { publicInput: { gapM: 4, files: [{ path: "bad.bin", base64: "not-valid-base64!!!" }] } },
        /invalid path or unreadable content/u,
      ],
      [
        { publicInput: { gapM: 4, files: [{ path: "../escape.csv", text: "a,b\n" }] } },
        /invalid path or unreadable content/u,
      ],
      [
        {
          publicInput: {
            gapM: 4,
            files: [
              { path: "sub", text: "a" },
              { path: "sub/nested.csv", text: "b" },
            ],
          },
        },
        /duplicates or overlaps/u,
      ],
      [{ publicInput: { workspace: { "data.csv": blob } } }, /publicInput\.files/u],
    ] satisfies [Partial<TaskPackage>, RegExp][]) {
      expect(packageGate(CONTRACT, pkg(changes))).toMatchObject({
        outcome: "refused",
        reason: matching(fact),
      });
    }
    for (const reserved of [
      "public/load.csv",
      "PUBLIC/task.json",
      "answer.json",
      "ANSWER.JSON",
      "answer.json/data.csv",
      "deliverables/out.csv",
    ]) {
      expect(
        packageGate(CONTRACT, pkg({ publicInput: { gapM: 4, files: [{ path: reserved, text: "x" }] } })),
      ).toMatchObject({ outcome: "refused", reason: matching(/reserved workspace host path/u) });
    }
    expect(
      packageGate(CONTRACT, pkg({ publicInput: { from_file: "parts/in.csv", extra: 1 } })),
    ).toMatchObject({ outcome: "passed" });
    expect(INLINE_INPUT_BYTES).toBe(65_536);
    const overhead = Buffer.byteLength(JSON.stringify({ d: "" }, null, 2), "utf8");
    const exact = { d: "x".repeat(INLINE_INPUT_BYTES - overhead) };
    expect(packageGate(CONTRACT, pkg({ publicInput: exact }))).toEqual({ outcome: "passed" });
    expect(packageGate(CONTRACT, pkg({ publicInput: { d: `${exact.d}x` } }))).toMatchObject({
      outcome: "refused",
      reason: matching(/publicInput\.files/u),
    });
    expect(
      packageGate(
        CONTRACT,
        pkg({ publicInput: { series: Array.from({ length: 12_000 }, (_, index) => index) } }),
      ),
    ).toMatchObject({ outcome: "refused", reason: matching(/publicInput\.files/u) });
    expect(opened({ files: [{ path: "a.csv", text: "x" }] }, "public/files")).toEqual({
      files: [{ path: "a.csv", file: "public/files/a.csv", bytes: 1 }],
    });
    expect(
      packageGate(
        CONTRACT,
        pkg({
          publicInput: {
            gapM: 4,
            files: [
              { path: "inputs/public/load.csv", text: blob },
              { path: "files/public/files.csv", text: "ok" },
            ],
          },
        }),
      ),
    ).toEqual({ outcome: "passed" });
  });
});

describe("the task states", () => {
  const at = "2026-10-09T00:00:00.000Z";
  const proposedAs = (version: string): LogEvent => ({ at, kind: "task.proposed", data: { version } });
  const admissionAs = (version: string, number: number, outcome = "passed"): LogEvent => ({
    at,
    kind: "task.gate",
    data: { version, gate: number, outcome },
  });
  const stateAs = (version: string, to: string): LogEvent => ({
    at,
    kind: "task.state",
    data: { version, state: to },
  });
  const held = [proposedAs("v1"), admissionAs("v1", 1)];

  it("holds a task out once it passes task admission, and no sooner", () => {
    expect(taskStates([proposedAs("v1")])).toEqual(new Map([["v1", "held"]]));
    for (const versions of [[], ["v1", 1], "v1"])
      expect(() => releasedVersions({ state: "released", versions })).toThrow("needs task versions");
    expect(taskSets([proposedAs("v1")])).toMatchObject({ held: [], released: [] });
    expect(taskSets(held)).toMatchObject({ held: ["v1"], released: [] });
    const two = [proposedAs("v2"), proposedAs("v1"), admissionAs("v1", 1), admissionAs("v2", 1)];
    expect(taskSets(two).held).toEqual(["v2", "v1"]);
    const refused = [proposedAs("v1"), admissionAs("v1", 1, "refused"), stateAs("v1", "refused")];
    expect(taskStates(refused).get("v1")).toBe("refused");
    expect(taskSets(refused).held).toEqual([]);
    const rel = [
      ...held,
      admissionAs("v1", 2, "refused"),
      stateAs("v1", "too-easy"),
      stateAs("v1", "released"),
    ];
    expect(taskSets(rel, 1)).toMatchObject({ held: ["v1"], released: [] });
    expect(taskSets(rel)).toMatchObject({ held: [], released: ["v1"] });
    expect(admissionsOf(rel)).toEqual(new Map([["v1", false]]));
    expect(taskStates(rel, 1).get("v1")).toBe("held");
  });

  it("refuses impossible state transitions", () => {
    for (const [events, fact] of [
      [[stateAs("v1", "held")], /v1.*not proposed/u],
      [[proposedAs("v1"), proposedAs("v1")], /v1.*twice/u],
      [[{ at, kind: "task.state", data: { state: "held" } }], /task.state.*version/u],
      [[{ at, kind: "task.state", data: { state: "held", versions: [] } }], /task.state.*versions/u],
      [[{ at, kind: "task.state", data: { state: "held", versions: ["v1", 2] } }], /task.state.*versions/u],
      [[...held, admissionAs("v1", 1)], /v1.*gate twice/u],
      [[proposedAs("v1"), stateAs("v1", "released")], /held.*released.*gate/u],
      [
        [proposedAs("v1"), admissionAs("v1", 1, "refused"), stateAs("v1", "disputed")],
        /held.*disputed.*gate/u,
      ],
      [[...held, stateAs("v1", "released"), stateAs("v1", "held")], /released.*held/u],
      [[...held, stateAs("v1", "disputed"), stateAs("v1", "released")], /disputed.*released/u],
      [[...held, stateAs("v1", "refused"), stateAs("v1", "released")], /refused.*released/u],
      [[...held, stateAs("v1", "promoted")], /held.*no known state/u],
    ] satisfies [LogEvent[], RegExp][]) {
      expect(() => taskStates(events)).toThrow(fact);
    }
  });
});
