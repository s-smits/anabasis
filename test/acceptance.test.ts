import { describe, expect, it } from "bun:test";
import {
  AUTHOR,
  authoredFaults,
  departure,
  HOST_TOOL,
  isAuthoredInstrument,
  isKnownInstrument,
  JUDGE,
  readChecker,
  unadmitted,
} from "../src/kernel/acceptance.ts";
import type { Control, Read } from "../src/kernel/acceptance.ts";
import { TIE_TOLERANCE } from "../src/kernel/compare.ts";
import type { Contract } from "../src/kernel/contract.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { applicableTruthChecks, decides } from "../src/kernel/verify.ts";
import type { Brief, Task, Verifier, VerifyResult } from "../src/kernel/verify.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "../src/meta/json-shape.ts";
import { matching } from "./helpers/matchers.ts";
import { keyIfDefined } from "../src/meta/optional-key.ts";
import type { AnswerFile } from "../src/kernel/answer-files.ts";

const BRIEF: Brief = {
  correctnessContract: "check-program/v1",
  truthChecks: [
    {
      id: "mass",
      citedDecisionIds: ["r1"],
      execution: {
        families: "all",
        artifactPaths: ["$"],
        publicInputPaths: [],
        hidden: "none",
        evidence: { kind: "external", requiredToolIds: ["fe"] },
      },
    },
    {
      id: "span",
      citedDecisionIds: ["r2"],
      execution: {
        families: ["roof"],
        artifactPaths: ["$"],
        publicInputPaths: [],
        hidden: "none",
        evidence: { kind: "authored" },
      },
    },
  ],
};
const ROOF: Task = { taskId: "roof-1", family: "roof", publicInput: null, hidden: null };
const MAST: Task = { taskId: "mast-1", family: "mast", publicInput: null, hidden: null };
const HEAVY: Contract = {
  answerFormat: { type: "object", required: ["mass"], properties: { mass: { type: "number", minimum: 11 } } },
  conventions: "",
  rules: [],
  scope: "",
};
const SOUND: Control[] = [
  { taskId: "roof-1", answer: { mass: 5 }, refusedBy: null },
  { taskId: "roof-1", answer: { mass: 50 }, refusedBy: "mass" },
  { taskId: "roof-1", answer: { mass: 5, span: 1 }, refusedBy: "span" },
  { taskId: "mast-1", answer: { mass: 5 }, refusedBy: null },
];

const verify: Verifier = async (task, answer) => {
  const fields = asRecord(answer);
  const heavy = isNumber(fields?.mass) && fields.mass > 10;
  const short = task.family === "roof" && isNumber(fields?.span) && fields.span < 5;
  const blocking = [...(heavy ? ["mass"] : []), ...(short ? ["span"] : [])];
  return blocking.length === 0 ? { kind: "pass" } : { kind: "fail", blocking };
};
const passAll: Verifier = async () => ({ kind: "pass" });

const reading = (given: Partial<Read> & Pick<Read, "tasks" | "controls">) =>
  readChecker({
    brief: BRIEF,
    contract: HEAVY,
    verify,
    found: () => true,
    width: 2,
    probes: false,
    ...given,
  });

const readUnder = (answerFormat: JsonObject, checks: Verifier = passAll) =>
  reading({
    contract: { answerFormat, conventions: "", rules: [], scope: "" },
    verify: checks,
    tasks: [ROOF, MAST],
    controls: [],
  });

function prng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  return {
    int: (bound: number) => Math.floor(next() * bound),
    pick: <T>(items: readonly T[]): T => {
      const item = items[Math.floor(next() * items.length)];
      if (item === undefined) throw new Error("empty pick");
      return item;
    },
    shuffle: <T>(items: readonly T[]): T[] => {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        const a = copy[i];
        const b = copy[j];
        if (a !== undefined && b !== undefined) {
          copy[i] = b;
          copy[j] = a;
        }
      }
      return copy;
    },
  };
}

describe("control tallies, faults, and instruments", () => {
  it("tallies applicable controls, detects mismatches/flakiness/missing tools, suppresses spurious unrun faults, and rejects unknown tasks", async () => {
    const clean = await reading({ tasks: [ROOF, MAST], controls: SOUND });
    expect(clean.faults).toEqual([]);
    expect(clean.checks).toEqual([
      { id: "mass", instrument: "fe", missing: [], passed: 3, refused: 1, named: 1, caught: 1 },
      { id: "span", instrument: "author", missing: [], passed: 2, refused: 1, named: 1, caught: 1 },
    ]);

    await expect(
      reading({ tasks: [ROOF], controls: [{ taskId: "ghost-1", answer: { mass: 5 }, refusedBy: null }] }),
    ).rejects.toThrow("ghost-1, which the pack holds no task for");

    let calls = 0;
    const flaky: Verifier = async (task, answer) => {
      if (asRecord(answer)?.flaky === true) {
        const first = calls === 0;
        calls += 1;
        if (first) return { kind: "fail", blocking: ["mass"] };
      }
      return verify(task, answer);
    };
    const bad = await reading({
      verify: flaky,
      tasks: [ROOF],
      width: 1,
      controls: [
        { taskId: "roof-1", answer: { mass: 50 }, refusedBy: null },
        { taskId: "roof-1", answer: { mass: 5 }, refusedBy: "span" },
        { taskId: "roof-1", answer: { mass: 5, flaky: true }, refusedBy: null },
      ],
    });
    expect(bad.faults).toEqual([
      matching(/Accept.*roof-1.*failed \(fail mass\)/u),
      matching(/Reject.*roof-1.*not refused by span \(pass\)/u),
      matching(/roof-1.*fail mass then pass/u),
      matching(/mass.*no reject control/u),
      matching(/span.*refused nothing/u),
    ]);
    const once = await reading({
      tasks: [ROOF],
      width: 1,
      controls: [
        { taskId: "roof-1", answer: { mass: 5 }, refusedBy: null },
        { taskId: "roof-1", answer: { mass: 50 }, refusedBy: "span" },
      ],
    });
    expect(once.faults.some((f) => f.includes("mass has refused no reject control"))).toBe(true);

    const crashing: Verifier = async (_task, answer) =>
      asRecord(answer)?.mass === 5
        ? { kind: "faulty", check: "mass", reason: "segfault" }
        : { kind: "fail", blocking: ["span"] };
    const unrun = await reading({
      tasks: [ROOF],
      controls: [
        { taskId: "roof-1", answer: { mass: 5 }, refusedBy: null },
        { taskId: "roof-1", answer: { mass: 50 }, refusedBy: "span" },
      ],
      verify: crashing,
      found: (tool) => tool !== "fe",
      width: 1,
    });
    expect(unrun.faults.some((f) => f.includes("mass names fe"))).toBe(true);
    expect(unrun.faults.some((f) => f.includes("mass could not run") && f.includes("segfault"))).toBe(true);
    expect(unrun.faults.some((f) => f.includes("mass has refused nothing"))).toBe(false);
    expect(unrun.faults.some((f) => f.includes("mass has let nothing pass"))).toBe(false);
    expect(unrun.faults.some((f) => f.includes("span has let nothing pass"))).toBe(true);

    const emptyDeliverable = await reading({
      tasks: [ROOF],
      width: 1,
      controls: [
        {
          taskId: "roof-1",
          answer: { mass: 5 },
          files: [
            { path: "report.md", base64: "", text: "" },
            { path: "notes.md", base64: Buffer.from("ok").toString("base64"), text: "ok" },
          ],
          refusedBy: null,
        },
        {
          taskId: "roof-1",
          answer: { mass: 50 },
          files: [{ path: "reject.md", base64: "", text: "" }],
          refusedBy: "span",
        },
      ],
    });
    expect(emptyDeliverable.notes).toContainEqual(
      matching(/\[deliverable:roof-1:report\.md\].*empty extract/u),
    );
    expect(emptyDeliverable.notes.some((n) => n.includes("notes.md") || n.includes("reject.md"))).toBe(false);
  });

  it("names instruments from declared tools, enforces operator admission, and tracks checker departure", async () => {
    const engined: Brief = {
      ...BRIEF,
      truthChecks: BRIEF.truthChecks.map((check) =>
        check.id === "span"
          ? { ...check, execution: { ...check.execution, requiredToolIds: ["ccx", "gmsh"] } }
          : check,
      ),
    };
    const { checks: withEngines } = await reading({ brief: engined, tasks: [ROOF, MAST], controls: SOUND });
    expect(withEngines.map(({ id, instrument }) => [id, instrument])).toEqual([
      ["mass", "fe"],
      ["span", "ccx, gmsh"],
    ]);
    expect(authoredFaults(withEngines, new Set())).toEqual([]);

    const drafted: Brief = {
      ...BRIEF,
      truthChecks: BRIEF.truthChecks.map((check) => ({
        ...check,
        execution: { ...check.execution, evidence: { kind: "authored" } },
      })),
    };
    const { checks: none } = await reading({ brief: drafted, tasks: [ROOF, MAST], controls: SOUND });
    expect(none.map(({ instrument }) => instrument)).toEqual([AUTHOR, AUTHOR]);
    expect(authoredFaults(none, new Set(["span"]))).toEqual([matching(/mass.*--admit mass/u)]);
    expect(authoredFaults(none, new Set(["mass", "span"]))).toEqual([]);

    const logged = (admitted: string[]): LogEvent => ({
      at: "2026-10-12T00:00:00.000Z",
      kind: "checker.read",
      data: { rows: none.map(({ id, instrument }) => ({ id, instrument })), admitted },
    });
    expect(unadmitted([logged(["span"])])).toEqual(["mass"]);
    expect(unadmitted([logged(["span"]), logged(["mass", "span"])])).toEqual([]);
    expect(unadmitted([logged(["span"])], [])).toEqual(["mass", "span"]);
    expect(unadmitted([logged(["span"])], [], "judge")).toEqual([]);
    expect(
      unadmitted(
        [
          {
            at: "2026-10-12T00:00:00.000Z",
            kind: "checker.read",
            data: { rows: [{ id: "j", instrument: JUDGE }] },
          },
        ],
        [],
        "judge",
      ),
    ).toEqual(["j"]);

    const froze = (contract: string, checks: string): LogEvent => ({
      at: "2026-10-08T00:00:00.000Z",
      kind: "contract.frozen",
      data: { contract, checks },
    });
    const own = { contract: "c-1", checks: "p-1" };
    expect(departure([], own)).toBeNull();
    expect(departure([froze("c-1", "p-1")], own)).toBeNull();
    expect(departure([froze("c-1", "p-0")], own)).toMatch(/another check program/u);
    expect(departure([froze("c-0", "p-0")], own)).toMatch(/another contract and check program/u);
  });

  it("reads objective instruments, missing objective tools, drifting values, and faulty objectives", async () => {
    const measured: Brief = { ...BRIEF, objective: { quantity: "mass in kg", direction: "lower" } };
    const weighed: Verifier = async (task, answer) => {
      const verdict = await verify(task, answer);
      const mass = asRecord(answer)?.mass;
      return verdict.kind === "pass" && isNumber(mass) ? { kind: "pass", objective: mass } : verdict;
    };
    const sound = { brief: measured, tasks: [ROOF, MAST], controls: SOUND };
    const { checks, faults } = await reading({ ...sound, verify: weighed });
    expect(faults).toEqual([]);
    expect(checks.at(-1)).toEqual({
      id: "objective",
      instrument: AUTHOR,
      missing: [],
      passed: 2,
      refused: 0,
      named: 0,
      caught: 0,
    });
    expect(authoredFaults(checks, new Set(["span"]))).toEqual([matching(/objective.*--admit objective/u)]);
    const rubric: Brief = {
      ...BRIEF,
      objective: {
        quantity: "score",
        direction: "higher",
        scale: "unit",
        items: [
          { id: "acc", weight: 1 },
          { id: "style", weight: 1, kind: "judge", criterion: "The answer reads plainly." },
        ],
      },
    };
    const { checks: mixed } = await reading({ ...sound, brief: rubric });
    expect(mixed.filter(({ id }) => id === "acc" || id === "style")).toEqual([
      { id: "style", instrument: JUDGE, missing: [], passed: 0, refused: 0, named: 0, caught: 0 },
    ]);
    expect(authoredFaults(mixed, new Set(["span", "objective"]))).toEqual([
      matching(/style.*--admit-judge/u),
    ]);

    const pyObj: Brief = { ...measured, objectiveTools: ["python3"] };
    const pyHost = await reading({
      ...sound,
      brief: pyObj,
      verify: weighed,
      found: (t) => (t === "python3" ? "host" : "pack"),
    });
    expect(pyHost.checks.at(-1)).toMatchObject({
      id: "objective",
      instrument: `${HOST_TOOL}python3`,
      missing: [],
    });
    expect(authoredFaults(pyHost.checks, new Set(["span"]))).toEqual([
      matching(/objective runs host tool python3.*--admit objective/u),
    ]);
    const pyMiss = await reading({
      ...sound,
      brief: pyObj,
      verify: weighed,
      found: (t) => (t === "python3" ? false : "pack"),
    });
    expect(pyMiss.faults).toEqual([matching(/objective names python3.*tool path/u)]);
    const engObj: Brief = { ...measured, objectiveTools: ["ngspice"] };
    const engOk = await reading({ ...sound, brief: engObj, verify: weighed, found: () => "pack" });
    expect(engOk.checks.at(-1)).toMatchObject({ id: "objective", instrument: "ngspice", missing: [] });
    expect(authoredFaults(engOk.checks, new Set(["span"]))).toEqual([]);
    const draftEng = await reading({ ...sound, brief: engObj, verify: weighed, found: () => "draft" });
    expect(draftEng.checks.at(-1)).toMatchObject({
      id: "objective",
      instrument: "draft:ngspice",
      missing: [],
    });
    expect(authoredFaults(draftEng.checks, new Set(["mass", "span"]))).toEqual([
      matching(/objective runs Examiner-staged ngspice.*--admit objective/u),
    ]);
    expect(authoredFaults(draftEng.checks, new Set(["mass", "span", "objective"]))).toEqual([]);
    expect(
      unadmitted([
        {
          at: "2026-10-12T00:00:00.000Z",
          kind: "checker.read",
          data: {
            rows: draftEng.checks.map(({ id, instrument }) => ({ id, instrument })),
            admitted: ["mass", "span"],
          },
        },
      ]),
    ).toEqual(["objective"]);

    let n = 0;
    const drifting: Verifier = async (t, a) => {
      const v = await weighed(t, a);
      if (v.kind !== "pass") return v;
      n += 1;
      return { ...v, objective: n };
    };
    expect(
      (
        await reading({
          brief: measured,
          verify: drifting,
          tasks: [ROOF],
          controls: SOUND.slice(0, 1),
          width: 1,
        })
      ).faults[0],
    ).toMatch(/roof-1.*pass 1.*pass 2/u);
    expect((await reading(sound)).faults).toEqual([matching(/objective.*measured nothing/u)]);
    const broken: Verifier = async (t, a) => {
      const v = await verify(t, a);
      return v.kind === "pass" ? { kind: "faulty", check: "objective", reason: "NaN" } : v;
    };
    expect((await reading({ ...sound, verify: broken })).faults).toEqual([
      matching(/roof-1.*faulty objective.*NaN/u),
      matching(/mast-1.*faulty objective.*NaN/u),
      matching(/objective.*not be measured.*NaN/u),
    ]);
  });
});

describe("do-nothing answer and schema synthesis", () => {
  const massField = (field: JsonObject) => ({
    type: "object",
    properties: { mass: field },
    required: ["mass"],
  });

  it("rejects passing/faulty do-nothing answers, notes unformed schemas, and handles primitives and local $ref cycles", async () => {
    const lax: Verifier = async (task, answer) =>
      task.family === "roof" && asRecord(answer)?.span === undefined
        ? { kind: "faulty", check: "span", reason: "no span to read" }
        : verify(task, answer);
    const idleFaults = async (checks: Verifier) =>
      (await readUnder({ type: "object" }, checks)).faults.filter((f) =>
        f.startsWith("Minimal schema-valid"),
      );
    expect(await idleFaults(lax)).toEqual([
      matching(/roof-1.*faulty span.*no span to read/u),
      matching(/mast-1.*pass/u),
    ]);
    expect(await idleFaults(async () => ({ kind: "fail", blocking: ["mass"] }))).toEqual([]);

    const unformed = await readUnder(massField({ type: "string", pattern: "^[0-9]+$" }));
    expect(unformed.rejected).toEqual([]);
    expect(unformed.faults.filter((f) => f.startsWith("Minimal schema-valid"))).toEqual([]);
    expect(unformed.notes).toHaveLength(1);
    expect(unformed.notes[0]).toContain('{"mass":""}');
    expect(unformed.unformed).toContain("pattern");

    const cases: readonly [JsonObject, JsonValue][] = [
      [massField({ const: "fixed" }), { mass: "fixed" }],
      [massField({ enum: ["a", "b"] }), { mass: "a" }],
      [massField({ anyOf: [{ type: "boolean" }, { type: "string" }] }), { mass: false }],
      [massField({ oneOf: [{ type: "integer", exclusiveMinimum: 4 }] }), { mass: 5 }],
      [massField({ type: ["string", "null"], minLength: 3 }), { mass: "xxx" }],
      [massField({ type: "array", minItems: 2, items: { type: "number", minimum: 7 } }), { mass: [7, 7] }],
      [massField({ type: "unknown" }), { mass: null }],
      [massField({ type: "array", minItems: 1 }), { mass: [null] }],
      [massField({ $ref: "#/" }), { mass: null }],
    ];
    for (const [schema, expected] of cases) {
      expect((await readUnder(schema)).idle).toEqual(expected);
    }

    const cites = { type: "array", items: { type: "string" } };
    for (const $ref of ["#/$defs/ci~1tes~0", "#/$defs/choices/anyOf/0"]) {
      const referred = await readUnder({
        ...massField({
          type: "object",
          required: ["cites", "more"],
          properties: { cites: { $ref }, more: { $ref } },
        }),
        $defs: { "ci/tes~": cites, choices: { anyOf: [cites] } },
      });
      expect([referred.idle, referred.unformed]).toEqual([{ mass: { cites: [], more: [] } }, null]);
    }
    const looped = await readUnder({
      $defs: { node: { $ref: "#/$defs/node" } },
      ...massField({ $ref: "#/$defs/node" }),
    });
    expect([looped.idle, looped.unformed === null]).toEqual([{ mass: null }, false]);
    const named = await readUnder({
      $defs: { node: { $id: "node", $ref: "node" } },
      ...massField({ $ref: "node" }),
    });
    expect(named.unformed === null).toBe(false);
  });
});

const kindOf = (text: string) => /^\[(\S+)\] /u.exec(text)?.[1]?.replace(":", " ") ?? `unknown: ${text}`;
const kindsOf = ({ faults, notes }: { faults: readonly string[]; notes: readonly string[] }) =>
  [...faults.map((one) => `fault ${kindOf(one)}`), ...notes.map((one) => `note ${kindOf(one)}`)].toSorted();

const OK_CHECK: Brief["truthChecks"][number] = {
  id: "ok",
  citedDecisionIds: ["r1"],
  execution: {
    families: "all",
    artifactPaths: ["$"],
    publicInputPaths: ["$"],
    hidden: "whole",
    evidence: { kind: "authored" },
  },
};
const IDS = [1, 2, 3] as const;
const idOf = (task: Task) => Number(asRecord(task.publicInput)?.id);
const fileText = (files: readonly AnswerFile[] | undefined) => {
  const hit = files?.find((f) => f.path === "table.csv");
  return hit === undefined ? null : Buffer.from(hit.base64, "base64").toString();
};

describe("what the probes find each input does (probeReading)", () => {
  const TABLE = "x\n1\n";
  const DIMS = {
    task: ["bound", "partial", "unbound"],
    hidden: ["valid", "objective", "unread", "same", "none", "non-result"],
    files: ["none", "empty", "unread", "presence", "header", "rows", "one line"],
    judge: ["code", "mixed", "judged"],
  } as const;
  type World = { [K in keyof typeof DIMS]: (typeof DIMS)[K][number] };
  const objectiveOf = (judge: World["judge"]): NonNullable<Brief["objective"]> => {
    const plain = {
      id: "plain",
      weight: 1,
      kind: "judge",
      criterion: "The note explains the flags.",
    } as const;
    if (judge === "code") return { quantity: "score", direction: "higher" };
    const items = judge === "mixed" ? [{ id: "acc", weight: 1 }, plain] : [plain];
    return { quantity: "score", direction: "higher", scale: "unit", items };
  };
  const checker =
    (world: World): Verifier =>
    async (task, answer, _scratch, files) => {
      const id = idOf(task);
      const v = asRecord(answer)?.v;
      const k = asRecord(task.hidden)?.k;
      const bound = {
        bound: v === task.taskId,
        partial: v === task.taskId || (id === 2 && v === "ex-001"),
        unbound: isString(v) && v !== "",
      }[world.task];
      const text = fileText(files);
      const delivered = {
        none: true,
        empty: true,
        unread: true,
        presence: text !== null,
        header: text?.startsWith("x\n") === true,
        rows: (text?.split("\n").filter(Boolean).length ?? 0) > 1,
        "one line": text?.split("\n")[0] === "x",
      }[world.files];
      if (!bound || !delivered || (world.hidden === "valid" && k !== id)) {
        return { kind: "fail", blocking: ["ok"] };
      }
      if (world.hidden === "non-result" && k !== id) return { kind: "non-result", reason: "wall timeout" };
      if (world.judge === "judged") return { kind: "pass" };
      const objective = 0.6 + id / 10 + (world.hidden === "objective" && k === id ? 0.1 : 0);
      return world.judge === "mixed"
        ? { kind: "pass", objective, scores: { acc: objective } }
        : { kind: "pass", objective };
    };
  const readWorld = (world: World) => {
    const table = world.files === "one line" ? "x" : TABLE;
    const files =
      world.files === "none"
        ? undefined
        : world.files === "empty"
          ? []
          : [{ path: "table.csv", base64: btoa(table), text: table }];
    const control = (id: number, v: string): Control => ({
      taskId: `ex-00${String(id)}`,
      answer: { v },
      ...keyIfDefined("files", files),
      refusedBy: v === "" ? "ok" : null,
    });
    const objective = objectiveOf(world.judge);
    return readChecker({
      brief: { correctnessContract: "check-program/v1", objective, truthChecks: [OK_CHECK] },
      contract: {
        answerFormat: {
          type: "object",
          required: ["v"],
          properties: { v: { type: "string" } },
        },
        conventions: "",
        rules: [],
        scope: "",
      },
      verify: checker(world),
      tasks: IDS.map((id) => ({
        taskId: `ex-00${String(id)}`,
        family: "f",
        publicInput: { id },
        hidden: world.hidden === "none" ? null : { k: world.hidden === "same" ? 1 : id },
      })),
      controls: [...IDS.map((id) => control(id, `ex-00${String(id)}`)), control(1, "")],
      found: () => true,
      width: 2,
    });
  };
  const expected = (world: World): string[] => {
    const judged = world.judge !== "code";
    const coded = world.judge !== "judged";
    const hiddenBlind = world.hidden === "unread" || (world.hidden === "objective" && !coded);
    const hasPassProbe =
      world.task !== "bound" ||
      world.files === "unread" ||
      (world.hidden !== "none" &&
        world.hidden !== "same" &&
        world.hidden !== "valid" &&
        world.hidden !== "non-result");
    return [
      ...(world.task === "unbound" ? IDS.map((id) => `fault unbound ex-00${String(id)}`) : []),
      ...(hiddenBlind ? [judged ? "note hidden" : "fault hidden"] : []),
      ...(world.files === "unread" ? ["fault files"] : []),
      ...(world.judge === "mixed" && !hasPassProbe ? ["note unprobed acc"] : []),
    ].toSorted();
  };

  it("names exactly the planted blindness in every world of task, hidden, files and judge", async () => {
    const worlds = DIMS.task.flatMap((task) =>
      DIMS.hidden.flatMap((hidden) =>
        DIMS.files.flatMap((files) => DIMS.judge.map((judge): World => ({ task, hidden, files, judge }))),
      ),
    );
    const seen = await Promise.all(
      worlds.map(async (world) => [world, kindsOf(await readWorld(world))] as const),
    );
    for (const [world, kinds] of seen) expect([world, kinds]).toEqual([world, expected(world)]);
    const named = new Set(
      seen.flatMap(([, kinds]) => kinds.map((kind) => kind.split(" ").slice(0, 2).join(" "))),
    );
    expect([...named].toSorted()).toEqual([
      "fault files",
      "fault hidden",
      "fault unbound",
      "note hidden",
      "note unprobed",
    ]);
  });
});

describe("flat and binary rubric items", () => {
  it("notes an item flat or binary across controls and probes, and unprobed when no probe passes", async () => {
    const objective = {
      quantity: "weighted score",
      direction: "higher" as const,
      scale: "unit" as const,
      items: [
        { id: "accuracy", weight: 3 },
        { id: "flat-item", weight: 1 },
      ],
    };
    const rubricRead = (hiddens: readonly (JsonValue | null)[], [low, high]: readonly [number, number]) =>
      readChecker({
        brief: { correctnessContract: "check-program/v1", objective, truthChecks: [OK_CHECK] },
        contract: {
          answerFormat: { type: "object", required: ["v"], properties: { v: { type: "number" } } },
          conventions: "",
          rules: [],
          scope: "",
          objective,
        },
        verify: async (task, answer) => {
          if (asRecord(answer)?.v !== idOf(task)) return { kind: "fail", blocking: ["ok"] };
          const own = asRecord(task.hidden)?.h === idOf(task);
          const [accuracy, flat] = [own ? high : low, own ? 1 : 0.995];
          return {
            kind: "pass",
            objective: (3 * accuracy + flat) / 4,
            scores: { accuracy, "flat-item": flat },
          };
        },
        tasks: hiddens.map((hidden, at) => ({
          taskId: `ex-00${String(at + 1)}`,
          family: "f",
          publicInput: { id: at + 1 },
          hidden,
        })),
        controls: [
          ...IDS.map((id) => ({ taskId: `ex-00${String(id)}`, answer: { v: id }, refusedBy: null })),
          { taskId: "ex-001", answer: { v: 0 }, refusedBy: "ok" },
        ],
        found: () => true,
        width: 2,
      });
    const hiddens = IDS.map((h) => ({ h }));
    const rows: readonly [readonly [number, number], string[]][] = [
      [[0.2, 0.9], ["note flat flat-item"]],
      [
        [0.32, 0.5],
        ["note ceiling accuracy", "note flat flat-item"],
      ],
      [
        [0.01, 0.99],
        ["note binary accuracy", "note flat flat-item"],
      ],
      [
        [0, 0.01],
        ["fault hidden", "note binary accuracy", "note ceiling accuracy", "note flat flat-item"],
      ],
    ];
    for (const [span, kinds] of rows) {
      expect([span, kindsOf(await rubricRead(hiddens, span))]).toEqual([span, kinds]);
    }
    expect(kindsOf(await rubricRead([null, null, null], [0.2, 0.9]))).toEqual([
      "note ceiling accuracy",
      "note unprobed accuracy",
      "note unprobed flat-item",
    ]);

    const baselineRead = (
      baselinePayload: string,
      opts: { readonly baselineFirst?: boolean; readonly unmeasured?: boolean } = {},
    ) => {
      const baseControls: Control[] = [
        {
          taskId: "ex-001",
          answer: { files: ["deliverables/out.xlsx"] },
          files: [
            { path: "deliverables/out.xlsx", base64: baselinePayload },
            {
              path: "deliverables/bad.ipynb",
              base64: Buffer.from("{bad").toString("base64"),
              text: "{bad",
            },
          ],
          refusedBy: null,
          baseline: true,
        },
        ...(baselinePayload.endsWith(":baseline")
          ? [
              {
                taskId: "ex-002",
                answer: { files: ["deliverables/out.xlsx"] },
                files: [{ path: "deliverables/out.xlsx", base64: "ex-002:baseline" }],
                refusedBy: null,
                baseline: true as const,
              },
            ]
          : []),
      ];
      const specialistControls: Control[] = IDS.map((id) => ({
        taskId: `ex-00${String(id)}`,
        answer: { files: ["deliverables/out.xlsx"] },
        files: [{ path: "deliverables/out.xlsx", base64: `ex-00${String(id)}:specialist` }],
        refusedBy: null,
      }));
      const activeObj = opts.unmeasured === true ? undefined : objective;
      return readChecker({
        brief: {
          correctnessContract: "check-program/v1",
          ...(activeObj === undefined ? {} : { objective: activeObj }),
          truthChecks: [OK_CHECK],
        },
        contract: {
          answerFormat: {
            type: "object",
            required: ["files"],
            properties: { files: { type: "array", items: { type: "string" } } },
          },
          conventions: "",
          rules: [],
          scope: "",
          ...(activeObj === undefined ? {} : { objective: activeObj }),
        },
        verify: async (task, _answer, _signal, files) => {
          const payload = files?.find(({ path }) => path === "deliverables/out.xlsx")?.base64 ?? "";
          if (!payload.startsWith(`${task.taskId}:`)) return { kind: "fail", blocking: ["ok"] };
          if (activeObj === undefined) return { kind: "pass" };
          const accuracy = payload.endsWith(":specialist")
            ? 0.92
            : payload.endsWith(":exact")
              ? 0.92 - 0.04 / 3
              : payload.endsWith(":near")
                ? 0.915
                : payload.endsWith(":above")
                  ? 0.96
                  : 0.45;
          const taskOnly = 0.6 + 0.1 * idOf(task);
          return {
            kind: "pass",
            objective: (3 * accuracy + taskOnly) / 4,
            scores: { accuracy, "flat-item": taskOnly },
          };
        },
        tasks: IDS.map((id) => ({
          taskId: `ex-00${String(id)}`,
          family: "f",
          publicInput: { id },
          hidden: null,
        })),
        controls: [
          ...(opts.baselineFirst === true
            ? [...baseControls, ...specialistControls]
            : [...specialistControls, ...baseControls]),
          {
            taskId: "ex-001",
            answer: { files: ["deliverables/out.xlsx"] },
            files: [{ path: "deliverables/out.xlsx", base64: "invalid" }],
            refusedBy: "ok",
          },
        ],
        found: () => true,
        width: 2,
      });
    };
    const distinctBase = await baselineRead("ex-001:baseline");
    expect(distinctBase.faults).toEqual([]);
    expect(distinctBase.notes).toEqual([matching(/^\[flat:flat-item\]/u)]);
    expect((await baselineRead("ex-001:exact")).faults).toEqual([]);
    expect((await baselineRead("ex-001:baseline", { unmeasured: true })).faults).toEqual([]);
    const reorderedBase = await baselineRead("ex-001:baseline", { baselineFirst: true });
    expect(reorderedBase.faults).toEqual([]);
    expect(reorderedBase.notes).toEqual(distinctBase.notes);

    const tiedBase = await baselineRead("ex-001:near");
    expect(tiedBase.faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
    const invertedBase = await baselineRead("ex-001:above");
    expect(invertedBase.faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
    const rejectedBase = await baselineRead("invalid");
    expect(rejectedBase.faults).toEqual([matching(/^Baseline control for ex-001 failed/u)]);

    const multiObj = {
      quantity: "weighted score",
      direction: "higher" as const,
      scale: "unit" as const,
      items: [
        { id: "ph", weight: 1 },
        { id: "cost", weight: 1 },
        { id: "stuck", weight: 1 },
      ],
    };
    const multiTasks = IDS.map((id) => ({
      taskId: `ex-00${String(id)}`,
      family: "f",
      publicInput: { id },
      hidden: { k: id },
    }));
    const runMulti = (
      perTask: Readonly<
        Record<
          string,
          {
            readonly spec: Readonly<Record<string, number>>;
            readonly base: Readonly<Record<string, number>>;
          }
        >
      >,
      order: readonly number[] = [1, 2, 3],
    ) =>
      readChecker({
        brief: { correctnessContract: "check-program/v1", objective: multiObj, truthChecks: [OK_CHECK] },
        contract: {
          answerFormat: {
            type: "object",
            required: ["id", "role"],
            properties: { id: { type: "number" }, role: { type: "string" } },
          },
          conventions: "",
          rules: [],
          scope: "",
          objective: multiObj,
        },
        verify: async (task, answer) => {
          const rec = asRecord(answer);
          if (rec?.id !== idOf(task)) return { kind: "fail", blocking: ["ok"] };
          const row = perTask[task.taskId];
          const scores = rec?.role === "base" ? row?.base : row?.spec;
          if (scores === undefined) return { kind: "fail", blocking: ["ok"] };
          const own = asRecord(task.hidden)?.k === idOf(task);
          const ph = own ? (scores.ph ?? 0) : Math.max(0, (scores.ph ?? 0) - 0.2);
          const cost = scores.cost ?? 0;
          const stuck = scores.stuck ?? 0;
          return { kind: "pass", objective: (ph + cost + stuck) / 3, scores: { ph, cost, stuck } };
        },
        tasks: multiTasks,
        controls: [
          ...order.map((id) => ({
            taskId: `ex-00${String(id)}`,
            answer: { id, role: "spec" },
            refusedBy: null,
          })),
          ...order.map((id) => ({
            taskId: `ex-00${String(id)}`,
            answer: { id, role: "base" },
            refusedBy: null,
            baseline: true as const,
          })),
          { taskId: "ex-001", answer: { id: 0, role: "spec" }, refusedBy: "ok" },
        ],
        found: () => true,
        width: 2,
      });

    const staggered = await runMulti({
      "ex-001": { spec: { ph: 0.85, cost: 0.95, stuck: 0.6 }, base: { ph: 0.9, cost: 0.4, stuck: 0.6 } },
      "ex-002": { spec: { ph: 0.92, cost: 0.8, stuck: 0.7 }, base: { ph: 0.7, cost: 0.8, stuck: 0.7 } },
      "ex-003": { spec: { ph: 0.9, cost: 0.85, stuck: 0.8 }, base: { ph: 0.9, cost: 0.6, stuck: 0.8 } },
    });
    expect(staggered.faults).toEqual([]);
    expect(kindsOf(staggered)).toEqual(["note flat stuck"]);
    const staggeredPerm = await runMulti(
      {
        "ex-001": { spec: { ph: 0.85, cost: 0.95, stuck: 0.6 }, base: { ph: 0.9, cost: 0.4, stuck: 0.6 } },
        "ex-002": { spec: { ph: 0.92, cost: 0.8, stuck: 0.7 }, base: { ph: 0.7, cost: 0.8, stuck: 0.7 } },
        "ex-003": { spec: { ph: 0.9, cost: 0.85, stuck: 0.8 }, base: { ph: 0.9, cost: 0.6, stuck: 0.8 } },
      },
      [3, 1, 2],
    );
    expect(staggeredPerm.notes).toEqual(staggered.notes);

    const tradeoffOnly = await runMulti({
      "ex-001": { spec: { ph: 0.8, cost: 0.95, stuck: 0.9 }, base: { ph: 0.85, cost: 0.3, stuck: 0.6 } },
      "ex-002": { spec: { ph: 0.80999, cost: 0.95, stuck: 0.9 }, base: { ph: 0.8, cost: 0.3, stuck: 0.6 } },
      "ex-003": { spec: { ph: 0.8, cost: 0.95, stuck: 0.9 }, base: { ph: 0.82, cost: 0.3, stuck: 0.6 } },
    });
    expect(tradeoffOnly.faults).toEqual([]);
    expect(kindsOf(tradeoffOnly)).toEqual(["note baseline-item ph"]);
    expect(tradeoffOnly.notes[0]).toContain("max drop 0.00999");

    const nearFlat = await runMulti({
      "ex-001": { spec: { ph: 0.9, cost: 0.95, stuck: 0.50999 }, base: { ph: 0.5, cost: 0.3, stuck: 0.5 } },
      "ex-002": { spec: { ph: 0.9, cost: 0.95, stuck: 0.6 }, base: { ph: 0.5, cost: 0.3, stuck: 0.6 } },
      "ex-003": { spec: { ph: 0.9, cost: 0.95, stuck: 0.7 }, base: { ph: 0.5, cost: 0.3, stuck: 0.7 } },
    });
    expect(nearFlat.faults).toEqual([]);
    expect(kindsOf(nearFlat)).toEqual(["note ceiling stuck", "note flat stuck"]);
    expect(nearFlat.notes.join("\n")).toContain("max 0.00999");

    const lowerObj = { quantity: "mass in kg", direction: "lower" as const };
    const lowerRead = (baseMass: number) =>
      readChecker({
        brief: { correctnessContract: "check-program/v1", objective: lowerObj, truthChecks: [OK_CHECK] },
        contract: {
          answerFormat: { type: "object", required: ["mass"], properties: { mass: { type: "number" } } },
          conventions: "",
          rules: [],
          scope: "",
          objective: lowerObj,
        },
        verify: async (task, answer) => {
          const mass = asRecord(answer)?.mass;
          if (!isNumber(mass) || mass <= 0 || asRecord(answer)?.task !== task.taskId) {
            return { kind: "fail", blocking: ["ok"] };
          }
          return { kind: "pass", objective: mass };
        },
        tasks: [
          { taskId: "ex-001", family: "f", publicInput: { id: 1 }, hidden: null },
          { taskId: "ex-002", family: "f", publicInput: { id: 2 }, hidden: null },
        ],
        controls: [
          { taskId: "ex-001", answer: { task: "ex-001", mass: 10 }, refusedBy: null },
          { taskId: "ex-002", answer: { task: "ex-002", mass: 10 }, refusedBy: null },
          { taskId: "ex-001", answer: { task: "ex-001", mass: baseMass }, refusedBy: null, baseline: true },
          { taskId: "ex-001", answer: { task: "ex-001", mass: 0 }, refusedBy: "ok" },
        ],
        found: () => true,
        width: 2,
      });
    expect((await lowerRead(10.102)).faults).toEqual([]);
    expect((await lowerRead(10.1)).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
    expect((await lowerRead(9.5)).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);

    const pairedFlatBinary = await readChecker({
      brief: {
        correctnessContract: "check-program/v1",
        objective: {
          quantity: "weighted score",
          direction: "higher",
          scale: "unit",
          items: [
            { id: "cliff", weight: 1 },
            { id: "steady", weight: 1 },
            { id: "moving", weight: 1 },
          ],
        },
        truthChecks: [OK_CHECK],
      },
      contract: {
        answerFormat: {
          type: "object",
          required: ["id", "role"],
          properties: { id: { type: "number" }, role: { type: "string" } },
        },
        conventions: "",
        rules: [],
        scope: "",
      },
      verify: async (task, answer) => {
        const rec = asRecord(answer);
        if (rec?.id !== idOf(task)) return { kind: "fail", blocking: ["ok"] };
        const own = asRecord(task.hidden)?.k === idOf(task);
        const cliff = own ? 1 : 0;
        const steady = own ? 0.85 : 0.35;
        const moving = rec?.role === "base" ? 0.4 : 0.9;
        return {
          kind: "pass",
          objective: (cliff + steady + moving) / 3,
          scores: { cliff, steady, moving },
        };
      },
      tasks: multiTasks,
      controls: [
        ...IDS.map((id) => ({ taskId: `ex-00${String(id)}`, answer: { id, role: "spec" }, refusedBy: null })),
        ...IDS.map((id) => ({
          taskId: `ex-00${String(id)}`,
          answer: { id, role: "base" },
          refusedBy: null,
          baseline: true as const,
        })),
        { taskId: "ex-001", answer: { id: 0, role: "spec" }, refusedBy: "ok" },
      ],
      found: () => true,
      width: 2,
    });
    expect(pairedFlatBinary.faults).toEqual([]);
    expect(kindsOf(pairedFlatBinary)).toEqual(["note binary cliff", "note flat cliff", "note flat steady"]);
    expect(pairedFlatBinary.notes.find((n) => n.startsWith("[flat:steady]"))).toContain("3 paired controls");
    expect(pairedFlatBinary.notes.find((n) => n.startsWith("[flat:steady]"))).not.toContain("probes.");

    const dupSpecRead = (scores: readonly [number, number]) =>
      readChecker({
        brief: {
          correctnessContract: "check-program/v1",
          objective: { quantity: "score", direction: "higher", scale: "unit" },
          truthChecks: [OK_CHECK],
        },
        contract: {
          answerFormat: {
            type: "object",
            required: ["id", "score"],
            properties: { id: { type: "number" }, score: { type: "number" } },
          },
          conventions: "",
          rules: [],
          scope: "",
        },
        verify: async (task, answer) => {
          const rec = asRecord(answer);
          if (rec?.id !== idOf(task) || !isNumber(rec?.score)) return { kind: "fail", blocking: ["ok"] };
          return { kind: "pass", objective: rec.score };
        },
        tasks: multiTasks.slice(0, 2).map((t) => ({ ...t, hidden: null })),
        controls: [
          { taskId: "ex-001", answer: { id: 1, score: scores[0] }, refusedBy: null },
          { taskId: "ex-001", answer: { id: 1, score: scores[1] }, refusedBy: null },
          { taskId: "ex-002", answer: { id: 2, score: 0.9 }, refusedBy: null },
          { taskId: "ex-001", answer: { id: 1, score: 0.34 }, refusedBy: null, baseline: true },
          { taskId: "ex-001", answer: { id: 0, score: 0 }, refusedBy: "ok" },
        ],
        found: () => true,
        width: 2,
      });
    expect((await dupSpecRead([0.32, 0.35])).faults).toEqual((await dupSpecRead([0.35, 0.32])).faults);
    expect((await dupSpecRead([0.35, 0.32])).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);

    const hiddenThrowBase = {
      brief: { correctnessContract: "check-program/v1", truthChecks: [OK_CHECK] },
      contract: {
        answerFormat: { type: "object", required: ["v"], properties: { v: { type: "number" } } },
        conventions: "",
        rules: [],
        scope: "",
      },
      verify: async (task: Task, answer: JsonValue | undefined) => {
        if (asRecord(answer)?.v !== idOf(task)) return { kind: "fail" as const, blocking: ["ok"] };
        if (asRecord(task.hidden)?.k !== idOf(task)) {
          return { kind: "faulty" as const, check: "ok", reason: "missing hidden.calibration" };
        }
        return { kind: "pass" as const };
      },
      controls: [
        ...IDS.map((id) => ({ taskId: `ex-00${String(id)}`, answer: { v: id }, refusedBy: null })),
        { taskId: "ex-001", answer: { v: 0 }, refusedBy: "ok" },
      ],
      found: () => true,
      width: 2,
    };
    const diffSchemaThrow = await readChecker({
      ...hiddenThrowBase,
      tasks: IDS.map((id) => ({
        taskId: `ex-00${String(id)}`,
        family: "f",
        publicInput: { id },
        hidden: { [`k${String(id)}`]: id },
      })),
      verify: async (task, answer) => {
        if (asRecord(answer)?.v !== idOf(task)) {
          return { kind: "fail" as const, blocking: ["ok"], details: {} };
        }
        if (asRecord(task.hidden)?.[`k${String(idOf(task))}`] !== idOf(task)) {
          return { kind: "faulty" as const, check: "ok", reason: "missing hidden.calibration" };
        }
        return { kind: "pass" as const };
      },
    });
    expect(diffSchemaThrow.faults).toEqual([]);
    expect(diffSchemaThrow.notes).toEqual([
      matching(/^\[probe-faulty:hidden-swap:ok\] .*hidden-swap probe \(missing hidden\.calibration\)/u),
    ]);
    const sameSchemaThrow = await readChecker({
      ...hiddenThrowBase,
      tasks: IDS.map((id) => ({
        taskId: `ex-00${String(id)}`,
        family: "f",
        publicInput: { id },
        hidden: { k: id },
      })),
    });
    expect(sameSchemaThrow.faults).toEqual([
      matching(
        /^\[probe-faulty:hidden-swap:ok\] .*hidden-swap probe \(missing hidden\.calibration\).*worst-case score.*falling back by position/u,
      ),
    ]);
    expect(sameSchemaThrow.notes).toEqual([]);

    const mixedHidden = [1, "s", { k: 3 }] as const;
    const mixedHiddenThrow = await readChecker({
      ...hiddenThrowBase,
      tasks: mixedHidden.map((hidden, i) => ({
        taskId: `ex-00${String(i + 1)}`,
        family: "f",
        publicInput: { id: i + 1 },
        hidden,
      })),
      verify: async (task, answer) => {
        if (asRecord(answer)?.v !== idOf(task)) {
          return { kind: "fail" as const, blocking: ["ok"] };
        }
        const expected = mixedHidden[idOf(task) - 1];
        if (JSON.stringify(task.hidden) !== JSON.stringify(expected)) {
          return { kind: "faulty" as const, check: "ok", reason: "missing hidden.calibration" };
        }
        return { kind: "pass" as const };
      },
    });
    expect(mixedHiddenThrow.faults).toEqual([]);
    expect(mixedHiddenThrow.notes).toEqual([
      matching(/^\[probe-faulty:hidden-swap:ok\] .*hidden-swap probe \(missing hidden\.calibration\)/u),
    ]);
  });
});

describe("the edges each probe turns on", () => {
  const UNIT = { quantity: "score", direction: "higher", scale: "unit" } as const;
  const own = (task: Task, answer: JsonValue | undefined) => asRecord(answer)?.v === idOf(task);
  const TAGGED = /^(?:fault|note) (?!unknown)/u;

  it("binds, blinds, flattens and binarises on the fewest probes that can show it", async () => {
    const items = { ...UNIT, items: [{ id: "acc", weight: 1 }] };
    const scoredBy =
      (acc: (matched: boolean) => number | undefined): Verifier =>
      async (task, answer) => {
        if (!own(task, answer)) return { kind: "fail", blocking: ["ok"] };
        const score = acc(asRecord(task.hidden)?.k === idOf(task));
        return score === undefined
          ? { kind: "pass", objective: 1 }
          : { kind: "pass", objective: score, scores: { acc: score } };
      };
    const rows: readonly [string, (matched: boolean) => number | undefined, number, string[]][] = [
      ["constant", () => 1, 1, ["fault hidden", "note flat acc"]],
      ["all or nothing", (matched) => (matched ? 1 : 0), 2, ["note binary acc"]],
      ["scored on the control alone", (matched) => (matched ? 1 : undefined), 1, ["fault hidden"]],
    ];
    for (const [world, acc, controls, kinds] of rows) {
      const read = await readChecker({
        brief: { correctnessContract: "check-program/v1", objective: items, truthChecks: [OK_CHECK] },
        contract: {
          answerFormat: { type: "object", required: ["v"], properties: { v: { type: "number" } } },
          conventions: "",
          rules: [],
          scope: "",
        },
        verify: scoredBy(acc),
        tasks: [1, 2].map((id) => ({
          taskId: `ex-00${String(id)}`,
          family: "f",
          publicInput: { id },
          hidden: { k: id },
        })),
        controls: Array.from({ length: controls }, (_, at) => ({
          taskId: `ex-00${String(at + 1)}`,
          answer: { v: at + 1 },
          refusedBy: null,
        })),
        found: () => true,
        width: 2,
      });
      expect([world, kindsOf(read).filter((kind) => TAGGED.test(kind))]).toEqual([world, kinds]);
    }
    const blind = await readChecker({
      brief: { correctnessContract: "check-program/v1", objective: UNIT, truthChecks: [OK_CHECK] },
      contract: {
        answerFormat: { type: "object", required: ["n"], properties: { n: { type: "number" } } },
        conventions: "",
        rules: [],
        scope: "",
      },
      verify: async () => ({ kind: "pass", objective: 0.5 }),
      tasks: [1, 2].map((id) => ({
        taskId: `ex-00${String(id)}`,
        family: "f",
        publicInput: { id },
        hidden: { k: id },
      })),
      controls: [{ taskId: "ex-001", answer: { n: 4 }, refusedBy: null }],
      found: () => true,
      width: 2,
    });
    expect(kindsOf(blind).filter((kind) => TAGGED.test(kind))).toEqual([
      "fault hidden",
      "fault unbound ex-001",
    ]);

    const oneItemBrief: Brief = {
      correctnessContract: "check-program/v1",
      truthChecks: BRIEF.truthChecks.slice(0, 1),
      objective: { quantity: "score", direction: "higher", scale: "unit", items: [{ id: "q", weight: 1 }] },
    };
    const probeContract: Contract = {
      answerFormat: { type: "object", required: ["n"], properties: { n: { type: "number" } } },
      conventions: "",
      rules: [],
      scope: "",
    };
    const mkTasks = (n: number, withHidden = true): Task[] =>
      Array.from({ length: n }, (_, i) => ({
        taskId: `ex-00${String(i + 1)}`,
        family: "f",
        publicInput: { id: i + 1 },
        hidden: withHidden ? { k: i + 1 } : null,
      }));
    const defaultAnswer: JsonObject = { n: 4 };
    const runProbe = (
      tasks: readonly Task[],
      check: Parameters<typeof readChecker>[0]["verify"],
      answer: JsonObject = defaultAnswer,
    ) =>
      readChecker({
        brief: oneItemBrief,
        contract: probeContract,
        verify: check,
        tasks,
        controls: [{ taskId: "ex-001", answer, refusedBy: null }],
        found: () => true,
        width: 2,
      });

    const atFloor = await runProbe(mkTasks(2), async (task) => {
      const value = asRecord(task.hidden)?.k === 1 ? 0 : TIE_TOLERANCE;
      return { kind: "pass", objective: value, items: { q: value } };
    });
    expect(atFloor.faults.some((f) => f.includes("Swapping hidden values"))).toBe(false);

    const singleTask = await runProbe(mkTasks(1), async () => ({
      kind: "pass",
      objective: 0.5,
      items: { q: 0.5 },
    }));
    expect(singleTask.faults.some((f) => f.includes("passed every other example task"))).toBe(false);
    expect(singleTask.notes.some((n) => n.includes("code rubric item q"))).toBe(true);

    const zeroAccepted = await runProbe(mkTasks(2), async () => ({ kind: "fail", blocking: ["mass"] }));
    expect(zeroAccepted.notes.some((n) => n.includes("code rubric item q"))).toBe(false);

    const dupFaulty = await runProbe(
      mkTasks(3, false),
      async (task, answer) =>
        asRecord(answer)?.own === task.taskId
          ? { kind: "pass", objective: 0.5, items: { q: 0.5 } }
          : { kind: "faulty", check: "mass", reason: "boom" },
      { own: "ex-001", n: 4 },
    );
    expect(dupFaulty.faults.filter((f) => f.includes("Check mass faulted during task-swap"))).toHaveLength(1);
  });
});

describe("seeded property invariants", () => {
  it("conserves check tallies, preserves admission monotonicity, terminates doNothingAnswer, and is permutation-invariant", async () => {
    const rng = prng(20_261_123);
    const families = ["alpha", "beta", "gamma"] as const;

    for (let trial = 0; trial < 30; trial += 1) {
      const checkCount = 1 + rng.int(4);
      const truthChecks: Brief["truthChecks"] = Array.from({ length: checkCount }, (_, i) => ({
        id: `c${String(i)}`,
        citedDecisionIds: ["r1"],
        execution: {
          families: rng.int(2) === 0 ? "all" : [rng.pick(families)],
          artifactPaths: ["$"],
          publicInputPaths: [],
          hidden: "none",
          evidence: rng.int(2) === 0 ? { kind: "authored" } : { kind: "external", requiredToolIds: ["eng"] },
        },
      }));
      const randBrief: Brief = { correctnessContract: "check-program/v1", truthChecks };
      const tasks: Task[] = Array.from({ length: 2 + rng.int(3) }, (_, i) => ({
        taskId: `t-${String(i)}`,
        family: rng.pick(families),
        publicInput: { i },
        hidden: null,
      }));
      const controls: Control[] = Array.from({ length: 2 + rng.int(6) }, (_, i) => ({
        taskId: rng.pick(tasks).taskId,
        answer: { mass: i + 1 },
        refusedBy: rng.int(2) === 0 ? null : rng.pick(truthChecks).id,
      }));
      const failMap = new Map<string, string[]>();
      for (const c of controls) {
        const key = `${c.taskId}:${JSON.stringify(c.answer)}`;
        if (!failMap.has(key)) {
          const blocking = truthChecks
            .filter((chk) => {
              const task = tasks.find((t) => t.taskId === c.taskId);
              return (
                task !== undefined &&
                applicableTruthChecks(randBrief, task).some((a) => a.id === chk.id) &&
                rng.int(3) === 0
              );
            })
            .map((chk) => chk.id);
          failMap.set(key, blocking);
        }
      }
      const detVerify: Verifier = async (task, answer): Promise<VerifyResult> => {
        const blocking = failMap.get(`${task.taskId}:${JSON.stringify(answer)}`) ?? ["c0"];
        return blocking.length === 0 ? { kind: "pass" } : { kind: "fail", blocking };
      };

      const res = await reading({ brief: randBrief, tasks, controls, verify: detVerify });
      const byId = new Map(tasks.map((t) => [t.taskId, t]));
      for (const row of res.checks) {
        const applicableDecided = res.runs.filter(({ taskId, verdicts: [v] }) => {
          const t = byId.get(taskId);
          return (
            t !== undefined && decides(v) && applicableTruthChecks(randBrief, t).some((c) => c.id === row.id)
          );
        }).length;
        expect(row.passed + row.refused).toBe(applicableDecided);
        expect(row.caught).toBeLessThanOrEqual(row.named);
        expect(row.caught).toBeLessThanOrEqual(row.refused);
      }

      const authoredIds = res.checks.filter((c) => c.instrument === AUTHOR).map((c) => c.id);
      const enginedIds = res.checks.filter((c) => c.instrument !== AUTHOR).map((c) => c.id);
      expect(authoredFaults(res.checks, new Set(authoredIds))).toEqual([]);
      expect(authoredFaults(res.checks, new Set(enginedIds))).toEqual(authoredFaults(res.checks, new Set()));
      let prev = authoredFaults(res.checks, new Set()).length;
      const acc = new Set<string>();
      for (const id of res.checks.map((c) => c.id)) {
        acc.add(id);
        const now = authoredFaults(res.checks, acc).length;
        expect(now).toBeLessThanOrEqual(prev);
        prev = now;
      }

      if (trial < 15) {
        const perm = await reading({
          brief: randBrief,
          tasks: rng.shuffle(tasks),
          controls: rng.shuffle(controls),
          verify: detVerify,
        });
        expect(perm.checks).toEqual(res.checks);
        expect([...perm.faults].toSorted()).toEqual([...res.faults].toSorted());
        expect([...perm.notes].toSorted()).toEqual([...res.notes].toSorted());
      }
    }

    const genSchema = (depth: number): JsonObject => {
      if (depth <= 0) {
        return rng.pick<JsonObject>([
          { type: "string", minLength: rng.int(4) },
          { type: "integer", minimum: rng.int(5) },
          { type: "number", exclusiveMinimum: rng.int(3) },
          { type: "boolean" },
          { const: "k" },
          { enum: [1, 2] },
          { $ref: "#/$defs/self" },
        ]);
      }
      const kind = rng.int(3);
      if (kind === 0) {
        return {
          type: "object",
          required: ["a"],
          properties: { a: genSchema(depth - 1) },
        };
      }
      if (kind === 1) return { type: "array", minItems: rng.int(3), items: genSchema(depth - 1) };
      return { anyOf: [genSchema(depth - 1), { type: "string" }] };
    };
    for (let i = 0; i < 30; i += 1) {
      const schema: JsonObject = {
        type: "object",
        required: ["root"],
        properties: { root: genSchema(2) },
        $defs: { self: rng.int(2) === 0 ? { $ref: "#/$defs/self" } : { type: "string" } },
      };
      const out = await readUnder(schema, async (t) =>
        t.taskId === "roof-1" ? { kind: "fail", blocking: ["mass"] } : { kind: "pass" },
      );
      if (out.unformed === null) {
        expect(out.rejected).toHaveLength(2);
        expect(out.idleRejections).toBe(out.rejected.filter(({ verdict }) => verdict.kind === "fail").length);
      } else {
        expect(out.rejected).toEqual([]);
      }
    }
  });

  it("catches positional, suffix, basename-map, and multi-file duplicate lookups without false-faulting strict or extension-sweeping checks", async () => {
    const file: AnswerFile = { path: "recipe.json", base64: btoa('{"ok":true}'), text: '{"ok":true}' };
    const csv: AnswerFile = { path: "summary.csv", base64: btoa("k,v\n1,2\n"), text: "k,v\n1,2\n" };
    const base = {
      brief: {
        correctnessContract: "check-program/v1" as const,
        objective: { quantity: "score", direction: "higher" as const },
        truthChecks: [OK_CHECK],
      },
      contract: { conventions: "", rules: [], scope: "" },
      tasks: [
        { taskId: "ex-1", family: "f", publicInput: { id: 1 }, hidden: { k: 1 } },
        { taskId: "ex-2", family: "f", publicInput: { id: 2 }, hidden: { k: 2 } },
      ],
      controls: [
        { taskId: "ex-1", answer: { id: 1 }, files: [file, csv], refusedBy: null },
        { taskId: "ex-2", answer: { id: 2 }, files: [file, csv], refusedBy: null },
        { taskId: "ex-1", answer: { id: 0 }, files: [], refusedBy: "ok" },
      ],
      found: () => true,
      width: 2,
    };
    for (const badVerify of [
      async (task, answer, _s, files) => {
        const picked = files?.[0];
        return asRecord(answer)?.id === idOf(task) && picked?.text === '{"ok":true}'
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const picked = files?.at(-1);
        return asRecord(answer)?.id === idOf(task) && picked?.text === "k,v\n1,2\n"
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const picked = files?.find((f) => f.path.endsWith("summary.csv"));
        return asRecord(answer)?.id === idOf(task) && picked?.text === "k,v\n1,2\n"
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const byBase = Object.fromEntries((files ?? []).map((f) => [f.path.split("/").at(-1) ?? "", f]));
        return asRecord(answer)?.id === idOf(task) && byBase["recipe.json"]?.text === '{"ok":true}'
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const sorted = (files ?? [])
          .filter((f) => f.path.split("/").at(-1) === "summary.csv")
          .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        return asRecord(answer)?.id === idOf(task) && sorted.at(-1)?.text === "k,v\n1,2\n"
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const first = (files ?? []).find((f) => f.path.split("/").at(-1) === "summary.csv");
        const lastBase = files?.at(-1)?.path.split("/").at(-1);
        return asRecord(answer)?.id === idOf(task) &&
          first?.text === "k,v\n1,2\n" &&
          lastBase === "summary.csv"
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const allJsonValid = (files ?? [])
          .filter((f) => f.path.endsWith(".json"))
          .every((f) => {
            try {
              JSON.parse(f.text ?? "");
              return true;
            } catch {
              return false;
            }
          });
        const firstCsv = (files ?? []).find((f) => f.path.split("/").at(-1) === "summary.csv");
        return asRecord(answer)?.id === idOf(task) && allJsonValid && firstCsv?.text === "k,v\n1,2\n"
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
    ] satisfies readonly Verifier[]) {
      const res = await readChecker({ ...base, verify: badVerify });
      expect(res.faults.some((f) => f.startsWith("[duplicate-file:ex-1]"))).toBe(true);
    }

    expect([
      isKnownInstrument("author"),
      isKnownInstrument("judge"),
      isKnownInstrument("draft:tool"),
      isKnownInstrument("draft:alpha, host:beta"),
      isKnownInstrument(".."),
      isKnownInstrument("draft:.."),
    ]).toEqual([true, true, true, true, false, false]);
    const firstCheck = base.brief.truthChecks[0];
    expect(firstCheck).toBeDefined();
    if (firstCheck === undefined) return;
    const mixedTools = await readChecker({
      ...base,
      brief: {
        ...base.brief,
        truthChecks: [
          {
            ...firstCheck,
            execution: { ...firstCheck.execution, requiredToolIds: ["alpha", "beta"] },
          },
        ],
      },
      found: (id) => (id === "alpha" ? "draft" : id === "beta" ? "host" : false),
      verify: async (task, answer, _s, files) => {
        const picked = files?.find((f) => f.path === "recipe.json");
        return asRecord(answer)?.id === idOf(task) && picked?.text === '{"ok":true}'
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
    });
    expect(mixedTools.checks[0]?.instrument).toBe("draft:alpha, host:beta");
    for (const goodVerify of [
      async (task, answer, _s, files) => {
        const picked = files?.find((f) => f.path === "recipe.json");
        return asRecord(answer)?.id === idOf(task) && picked?.text === '{"ok":true}'
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const ok =
          asRecord(answer)?.id === idOf(task) &&
          (files?.length ?? 0) <= 4 &&
          files?.some((f) => f.path === "recipe.json" && f.text === '{"ok":true}') === true;
        return ok ? { kind: "pass", objective: 0.9 } : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const ok =
          asRecord(answer)?.id === idOf(task) &&
          files?.length === 2 &&
          files.some((f) => f.path === "recipe.json" && f.text === '{"ok":true}');
        return ok ? { kind: "pass", objective: 0.9 } : { kind: "fail", blocking: ["ok"] };
      },
      async (task, answer, _s, files) => {
        const allJsonValid = (files ?? [])
          .filter((f) => f.path.endsWith(".json"))
          .every((f) => {
            try {
              JSON.parse(f.text ?? "");
              return true;
            } catch {
              return false;
            }
          });
        const picked = files?.find((f) => f.path === "recipe.json");
        return asRecord(answer)?.id === idOf(task) && allJsonValid && picked?.text === '{"ok":true}'
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
      },
    ] satisfies readonly Verifier[]) {
      const res = await readChecker({ ...base, verify: goodVerify });
      expect(res.faults.some((f) => f.startsWith("[duplicate-file:"))).toBe(false);
    }

    expect(isKnownInstrument("pack, draft:evil")).toBe(true);
    expect(isKnownInstrument("pack, custom:evil")).toBe(false);
    expect(isKnownInstrument("pack, judge")).toBe(false);
    expect(isAuthoredInstrument("pack, draft:evil")).toBe(true);
    expect(
      authoredFaults(
        [{ id: "c1", instrument: "custom:foo", missing: [], passed: 1, refused: 1, named: 1, caught: 1 }],
        new Set(),
      )[0],
    ).toContain("names unrecognised instrument custom:foo");

    const deliverable = (path: string): AnswerFile => ({
      path,
      base64: Buffer.from("ok\n").toString("base64"),
      text: "ok\n",
    });
    const wsTasks: Task[] = [
      { taskId: "f1-1", family: "fam-a", publicInput: null, hidden: null },
      { taskId: "f2-1", family: "fam-b", publicInput: null, hidden: null },
      { taskId: "f3-1", family: "fam-c", publicInput: null, hidden: null },
    ];
    const wsContract: Contract = { conventions: "", rules: [], scope: "" };
    const wsBrief: Brief = {
      correctnessContract: "check-program/v1",
      truthChecks: [
        {
          id: "ok",
          citedDecisionIds: ["R1"],
          execution: {
            families: "all",
            artifactPaths: ["$"],
            publicInputPaths: [],
            hidden: "none",
            evidence: { kind: "authored" },
          },
        },
      ],
    };
    const wsVerify: Verifier = async (_task, answer, _signal, files) => {
      const names = new Set((files ?? []).map(({ path }) => path));
      const listed = asRecord(answer)?.files;
      const okManifest = !Array.isArray(listed) || listed.every((p) => isString(p) && names.has(p));
      return names.size > 0 && okManifest ? { kind: "pass" } : { kind: "fail", blocking: ["ok"] };
    };
    const uncheckedMultiFile = await readChecker({
      brief: wsBrief,
      contract: wsContract,
      verify: wsVerify,
      tasks: wsTasks,
      found: () => true,
      width: 2,
      controls: [
        {
          taskId: "f1-1",
          answer: { files: ["a.csv", "b.csv"] },
          files: [deliverable("b.csv"), deliverable("a.csv")],
          refusedBy: null,
        },
        {
          taskId: "f2-1",
          answer: { files: ["a.csv", "b.csv"] },
          files: [deliverable("a.csv"), deliverable("b.csv")],
          refusedBy: null,
        },
        {
          taskId: "f3-1",
          answer: { files: ["a.csv"] },
          files: [deliverable("a.csv")],
          refusedBy: null,
        },
        { taskId: "f1-1", answer: { files: [] }, files: [], refusedBy: "ok" },
      ],
    });
    expect(uncheckedMultiFile.notes).toContainEqual(
      matching(/^\[unchecked-file:f1-1:a\.csv\] Removing deliverable a\.csv/u),
    );
    expect(uncheckedMultiFile.notes).toContainEqual(
      matching(/^\[unchecked-file:f1-1:b\.csv\] Removing deliverable b\.csv/u),
    );
    expect(uncheckedMultiFile.notes.some((note) => note.startsWith("[unchecked-file:f3-1:"))).toBe(false);

    const bothChecked = await readChecker({
      brief: wsBrief,
      contract: wsContract,
      verify: async (_task, _answer, _signal, files) => {
        const names = new Set((files ?? []).map(({ path }) => path));
        return names.has("a.csv") && names.has("b.csv")
          ? { kind: "pass" }
          : { kind: "fail", blocking: ["ok"] };
      },
      tasks: wsTasks.slice(0, 2),
      found: () => true,
      width: 2,
      controls: [
        {
          taskId: "f1-1",
          answer: { files: ["a.csv", "b.csv"] },
          files: [deliverable("a.csv"), deliverable("b.csv")],
          refusedBy: null,
        },
        {
          taskId: "f2-1",
          answer: { files: ["a.csv", "b.csv"] },
          files: [deliverable("a.csv"), deliverable("b.csv")],
          refusedBy: null,
        },
        { taskId: "f1-1", answer: { files: [] }, files: [], refusedBy: "ok" },
      ],
    });
    expect(bothChecked.notes.some((note) => note.startsWith("[unchecked-file:"))).toBe(false);

    const cohortCsv: AnswerFile = {
      path: "analysis/cohort.csv",
      text: "id,val,flag\n101,42.5,yes\n102,38.0,no\n",
      base64: Buffer.from("id,val,flag\n101,42.5,yes\n102,38.0,no\n").toString("base64"),
    };
    const summaryCsv: AnswerFile = {
      path: "summary.csv",
      text: "model,estimate,notes\nprimary,1.42,clean fit\n",
      base64: Buffer.from("model,estimate,notes\nprimary,1.42,clean fit\n").toString("base64"),
    };
    const memoMd: AnswerFile = {
      path: "report.md",
      text: "Findings, by region\nWe observed 42 patients across 3 sites.\n",
      base64: Buffer.from("Findings, by region\nWe observed 42 patients across 3 sites.\n").toString(
        "base64",
      ),
    };
    const schemaOnlyCohort = await readChecker({
      brief: wsBrief,
      contract: wsContract,
      verify: async (_task, _answer, _signal, files) => {
        const cohort = files?.find((f) => f.path === "analysis/cohort.csv")?.text ?? "";
        const summary = files?.find((f) => f.path === "summary.csv")?.text ?? "";
        const memo = files?.find((f) => f.path === "report.md")?.text ?? "";
        const cohortOk =
          cohort.startsWith("id,val,flag\n101,") && cohort.includes(",yes\n102,") && cohort.endsWith(",no\n");
        const summaryOk = summary.startsWith("model,estimate,notes\nprimary,1.42,");
        return cohortOk && summaryOk && memo.length > 0
          ? { kind: "pass" }
          : { kind: "fail", blocking: ["ok"] };
      },
      tasks: wsTasks.slice(0, 2),
      found: () => true,
      width: 2,
      controls: [
        {
          taskId: "f1-1",
          answer: { files: ["analysis/cohort.csv", "report.md", "summary.csv"] },
          files: [cohortCsv, summaryCsv, memoMd],
          refusedBy: null,
        },
        {
          taskId: "f2-1",
          answer: { files: ["analysis/cohort.csv", "report.md", "summary.csv"] },
          files: [cohortCsv, summaryCsv, memoMd],
          refusedBy: null,
        },
        { taskId: "f1-1", answer: { files: [] }, files: [], refusedBy: "ok" },
      ],
    });
    expect(schemaOnlyCohort.notes.some((n) => n.startsWith("[unchecked-file:"))).toBe(false);
    expect(schemaOnlyCohort.notes).toContainEqual(
      matching(/^\[unchecked-values:f1-1:analysis\/cohort\.csv\] Perturbing data values/u),
    );
    expect(schemaOnlyCohort.notes.some((n) => n.startsWith("[unchecked-values:f1-1:summary.csv]"))).toBe(
      false,
    );
    expect(schemaOnlyCohort.notes.some((n) => n.startsWith("[unchecked-values:f1-1:report.md]"))).toBe(false);
  });
});
