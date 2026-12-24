import { describe, expect, it } from "bun:test";
import {
  AUTHOR,
  authoredFaults,
  checkerDigest,
  type Control,
  departure,
  HOST_TOOL,
  isAuthoredInstrument,
  isKnownInstrument,
  JUDGE,
  probeWitnessFiles,
  type Read,
  readChecker,
  type ToolAvailability,
  unadmitted,
} from "../src/kernel/acceptance.ts";
import type { AnswerFile } from "../src/kernel/answer-files.ts";
import { TIE_TOLERANCE } from "../src/kernel/compare.ts";
import type { Contract } from "../src/kernel/contract.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import {
  applicableTruthChecks,
  type Brief,
  decides,
  type Task,
  type Verifier,
  type VerifyResult,
} from "../src/kernel/verify.ts";
import {
  asRecord,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
} from "../src/meta/json-shape.ts";
import { sameJsonValue } from "../src/meta/digest.ts";
import { matching } from "./helpers/matchers.ts";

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
const OK_CHECK: Brief["truthChecks"][number] = {
  id: "ok",
  citedDecisionIds: ["r1"],
  execution: {
    families: "all",
    artifactPaths: ["$"],
    publicInputPaths: [],
    hidden: "whole",
    evidence: { kind: "authored" },
  },
};
const ROOF: Task = { taskId: "roof-1", family: "roof", publicInput: null, hidden: null };
const MAST: Task = { taskId: "mast-1", family: "mast", publicInput: null, hidden: null };
const IDS = [1, 2, 3] as const;
const emptyContract = (answerFormat?: JsonObject, objective?: Brief["objective"]): Contract => ({
  ...keyIfDefined("answerFormat", answerFormat),
  ...keyIfDefined("objective", objective),
  conventions: "",
  rules: [],
  scope: "",
});
const HEAVY = emptyContract({
  type: "object",
  required: ["mass"],
  properties: { mass: { type: "number", minimum: 11 } },
});
const SOUND: Control[] = [
  { taskId: "roof-1", answer: { mass: 5 }, refusedBy: null },
  { taskId: "roof-1", answer: { mass: 50 }, refusedBy: "mass" },
  { taskId: "roof-1", answer: { mass: 5, span: 1 }, refusedBy: "span" },
  { taskId: "mast-1", answer: { mass: 5 }, refusedBy: null },
];

const verify: Verifier = async (task, answer) => {
  const fields = asRecord(answer);
  const blocking = [
    ...(isNumber(fields?.mass) && fields.mass > 10 ? ["mass"] : []),
    ...(task.family === "roof" && isNumber(fields?.span) && fields.span < 5 ? ["span"] : []),
  ];
  return blocking.length === 0 ? { kind: "pass" } : { kind: "fail", blocking };
};
const passAll: Verifier = async () => ({ kind: "pass" });
const idOf = (task: Task) => Number(asRecord(task.publicInput)?.id);
const textFile = (path: string, text: string): AnswerFile => ({
  path,
  base64: Buffer.from(text).toString("base64"),
  text,
});
const kindOf = (text: string) => /^\[(\S+)\] /u.exec(text)?.[1]?.replace(":", " ") ?? `unknown: ${text}`;
const kindsOf = ({ faults, notes }: { faults: readonly string[]; notes: readonly string[] }) =>
  [...faults.map((one) => `fault ${kindOf(one)}`), ...notes.map((one) => `note ${kindOf(one)}`)].toSorted();
const makeTasks = (count: number, hiddenAt: (id: number) => JsonValue | null = () => null): Task[] =>
  Array.from({ length: count }, (_, i) => ({
    taskId: `ex-00${String(i + 1)}`,
    family: "f",
    publicInput: { id: i + 1 },
    hidden: hiddenAt(i + 1),
  }));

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
  reading({ contract: emptyContract(answerFormat), verify: checks, tasks: [ROOF, MAST], controls: [] });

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
        const [a, b] = [copy[i], copy[j]];
        if (a !== undefined && b !== undefined) [copy[i], copy[j]] = [b, a];
      }
      return copy;
    },
  };
}

describe("control tallies, faults, and instruments", () => {
  it("tallies controls, detects mismatches/flakiness/missing tools, suppresses unrun faults, flags empty deliverables, and rejects unknown tasks", async () => {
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
      if (asRecord(answer)?.flaky === true && calls++ === 0) return { kind: "fail", blocking: ["mass"] };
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

    const unnamed = await reading({
      tasks: [ROOF],
      controls: [
        { taskId: "roof-1", answer: { mass: 5 }, refusedBy: null },
        { taskId: "roof-1", answer: { mass: 50, span: 1 }, refusedBy: "span" },
      ],
    });
    expect(unnamed.faults).toEqual([matching(/mass.*no reject control/u)]);

    const unrun = await reading({
      tasks: [ROOF],
      width: 1,
      found: (tool) => tool !== "fe",
      verify: async (_task, answer) =>
        asRecord(answer)?.mass === 5
          ? { kind: "faulty", check: "mass", reason: "segfault" }
          : { kind: "fail", blocking: ["span"] },
      controls: [
        { taskId: "roof-1", answer: { mass: 5 }, refusedBy: null },
        { taskId: "roof-1", answer: { mass: 50 }, refusedBy: "span" },
      ],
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
          files: [textFile("report.md", ""), textFile("notes.md", "ok")],
          refusedBy: null,
        },
        { taskId: "roof-1", answer: { mass: 50 }, files: [textFile("reject.md", "")], refusedBy: "span" },
      ],
    });
    expect(emptyDeliverable.notes).toEqual([matching(/\[deliverable:roof-1:report\.md\].*empty extract/u)]);
  });

  it("names instruments, validates instrument names, enforces operator admission, and tracks checker departure", async () => {
    expect([
      isKnownInstrument("author"),
      isKnownInstrument("judge"),
      isKnownInstrument("draft:tool"),
      isKnownInstrument("draft:alpha, host:beta"),
      isKnownInstrument("pack, draft:evil"),
      isKnownInstrument("pack, custom:evil"),
      isKnownInstrument("pack, judge"),
      isKnownInstrument(".."),
      isKnownInstrument("draft:.."),
      isAuthoredInstrument("pack, draft:evil"),
    ]).toEqual([true, true, true, true, true, false, false, false, false, true]);
    expect(
      authoredFaults(
        [{ id: "c1", instrument: "custom:foo", missing: [], passed: 1, refused: 1, named: 1, caught: 1 }],
        new Set(),
      )[0],
    ).toContain("names unrecognised instrument custom:foo");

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

    const mixedBrief: Brief = {
      ...BRIEF,
      truthChecks: [
        { ...OK_CHECK, execution: { ...OK_CHECK.execution, requiredToolIds: ["alpha", "beta"] } },
      ],
    };
    const mixed = await reading({
      brief: mixedBrief,
      tasks: [ROOF],
      controls: SOUND.slice(0, 2),
      found: (id) => (id === "alpha" ? "draft" : id === "beta" ? "host" : false),
    });
    expect(mixed.checks[0]?.instrument).toBe("draft:alpha, host:beta");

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

    const froze = (contract: string, checks: string, tools?: string): LogEvent => ({
      at: "2026-10-08T00:00:00.000Z",
      kind: "contract.frozen",
      data: { contract, checks, ...keyIfDefined("tools", tools) },
    });
    const own = { contract: "c-1", checks: "p-1" };
    const equipped = { ...own, tools: "t-1" };
    expect(departure([froze("c-1", "p-1", "t-1")], own)).toBeNull();
    expect(departure([froze("c-1", "p-1")], equipped)).toBeNull();
    expect(departure([froze("c-1", "p-1", "t-0")], equipped)).toMatch(/another verifier tools/u);
    const digests = [own, equipped, { ...own, tools: "t-2" }].map(checkerDigest);
    expect(new Set(digests).size).toBe(digests.length);
    expect(departure([], own)).toBeNull();
    expect(departure([froze("c-1", "p-1")], own)).toBeNull();
    expect(departure([froze("c-1", "p-0")], own)).toMatch(/another check program/u);
    expect(departure([froze("c-0", "p-0")], own)).toMatch(/another contract and check program/u);
  });

  it("reads objective instruments, missing tools, judge admission, drifting values, and faulty objectives", async () => {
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

    const toolCases: readonly [string, ToolAvailability, string, RegExp | null, RegExp | null][] = [
      [
        "python3",
        "host",
        `${HOST_TOOL}python3`,
        null,
        /objective runs host tool python3.*--admit objective/u,
      ],
      ["python3", false, AUTHOR, /objective names python3.*tool path/u, null],
      ["ngspice", "pack", "ngspice", null, null],
      [
        "ngspice",
        "draft",
        "draft:ngspice",
        null,
        /objective runs Examiner-staged ngspice.*--admit objective/u,
      ],
    ];
    for (const [tool, availability, expectedInstrument, faultRe, admitRe] of toolCases) {
      const res = await reading({
        ...sound,
        brief: { ...measured, objectiveTools: [tool] },
        verify: weighed,
        found: (t) => (t === tool ? availability : "pack"),
      });
      expect(res.checks.at(-1)).toMatchObject({ id: "objective", instrument: expectedInstrument });
      expect(res.faults).toEqual(faultRe === null ? [] : [matching(faultRe)]);
      if (admitRe !== null) {
        expect(authoredFaults(res.checks, new Set(["mass", "span"]))).toEqual([matching(admitRe)]);
        expect(authoredFaults(res.checks, new Set(["mass", "span", "objective"]))).toEqual([]);
      } else if (faultRe === null) {
        expect(authoredFaults(res.checks, new Set(["mass", "span"]))).toEqual([]);
      }
      if (availability === "draft") {
        expect(
          unadmitted([
            {
              at: "2026-10-12T00:00:00.000Z",
              kind: "checker.read",
              data: {
                rows: res.checks.map(({ id, instrument }) => ({ id, instrument })),
                admitted: ["mass", "span"],
              },
            },
          ]),
        ).toEqual(["objective"]);
      }
    }

    let n = 0;
    const drifting: Verifier = async (t, a) => {
      const v = await weighed(t, a);
      return v.kind === "pass" ? { ...v, objective: ++n } : v;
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
      const hit = files?.find((f) => f.path === "table.csv");
      const text = hit === undefined ? null : Buffer.from(hit.base64, "base64").toString();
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
      world.files === "none" ? undefined : world.files === "empty" ? [] : [textFile("table.csv", table)];
    const control = (id: number, v: string): Control => ({
      taskId: `ex-00${String(id)}`,
      answer: { v },
      ...keyIfDefined("files", files),
      refusedBy: v === "" ? "ok" : null,
    });
    return readChecker({
      brief: {
        correctnessContract: "check-program/v1",
        objective: objectiveOf(world.judge),
        truthChecks: [OK_CHECK],
      },
      contract: emptyContract({ type: "object", required: ["v"], properties: { v: { type: "string" } } }),
      verify: checker(world),
      tasks: makeTasks(3, (id) => (world.hidden === "none" ? null : { k: world.hidden === "same" ? 1 : id })),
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
      ...(world.task === "unbound"
        ? IDS.map((id) => `${world.judge === "judged" ? "note" : "fault"} unbound ex-00${String(id)}`)
        : []),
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
    const named = new Set(seen.flatMap(([, kinds]) => kinds.map((k) => k.split(" ").slice(0, 2).join(" "))));
    expect([...named].toSorted()).toEqual([
      "fault files",
      "fault hidden",
      "fault unbound",
      "note hidden",
      "note unbound",
      "note unprobed",
    ]);
  });
});

describe("rubric sensitivity, baselines, and probe edges", () => {
  const UNIT = { quantity: "score", direction: "higher", scale: "unit" } as const;
  const TAGGED = /^(?:fault|note) (?!unknown)/u;
  const probeRead = (given: {
    readonly objective?: Brief["objective"];
    readonly answerFormat?: JsonObject;
    readonly tasks: readonly Task[];
    readonly controls: readonly Control[];
    readonly verify: Verifier;
  }) =>
    readChecker({
      brief: {
        correctnessContract: "check-program/v1",
        ...keyIfDefined("objective", given.objective),
        truthChecks: [OK_CHECK],
      },
      contract: emptyContract(given.answerFormat, given.objective),
      verify: given.verify,
      tasks: given.tasks,
      controls: given.controls,
      found: () => true,
      width: 2,
    });

  it("classifies flat, binary, ceiling, unprobed, baseline separation/trade-offs, lower-is-better, and hidden-swap faults", async () => {
    const twoItems = {
      ...UNIT,
      items: [
        { id: "accuracy", weight: 3 },
        { id: "flat-item", weight: 1 },
      ],
    };
    const vFormat = { type: "object", required: ["v"], properties: { v: { type: "number" } } };
    const rubricRead = (hiddens: readonly (JsonValue | null)[], [low, high]: readonly [number, number]) =>
      probeRead({
        objective: twoItems,
        answerFormat: vFormat,
        tasks: makeTasks(3, (id) => hiddens[id - 1] ?? null),
        controls: [
          ...IDS.map((id) => ({ taskId: `ex-00${String(id)}`, answer: { v: id }, refusedBy: null })),
          { taskId: "ex-001", answer: { v: 0 }, refusedBy: "ok" },
        ],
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
      });
    for (const [span, kinds] of [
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
    ] as const) {
      expect([
        span,
        kindsOf(
          await rubricRead(
            IDS.map((h) => ({ h })),
            span,
          ),
        ),
      ]).toEqual([span, [...kinds]]);
    }
    expect(kindsOf(await rubricRead([null, null, null], [0.2, 0.9]))).toEqual([
      "note ceiling accuracy",
      "note unprobed accuracy",
      "note unprobed flat-item",
    ]);

    const filesFormat = {
      type: "object",
      required: ["files"],
      properties: { files: { type: "array", items: { type: "string" } } },
    };
    const baselineRead = (payload: string, opts: { baselineFirst?: boolean; unmeasured?: boolean } = {}) => {
      const baseControls: Control[] = [
        {
          taskId: "ex-001",
          answer: { files: ["deliverables/out.xlsx"] },
          files: [
            { path: "deliverables/out.xlsx", base64: payload },
            textFile("deliverables/bad.ipynb", "{bad"),
          ],
          refusedBy: null,
          baseline: true,
        },
        ...(payload.endsWith(":baseline")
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
      const specs: Control[] = IDS.map((id) => ({
        taskId: `ex-00${String(id)}`,
        answer: { files: ["deliverables/out.xlsx"] },
        files: [{ path: "deliverables/out.xlsx", base64: `ex-00${String(id)}:specialist` }],
        refusedBy: null,
      }));
      const activeObj = opts.unmeasured === true ? undefined : twoItems;
      return probeRead({
        ...keyIfDefined("objective", activeObj),
        answerFormat: filesFormat,
        tasks: makeTasks(3),
        controls: [
          ...(opts.baselineFirst === true ? [...baseControls, ...specs] : [...specs, ...baseControls]),
          {
            taskId: "ex-001",
            answer: { files: ["deliverables/out.xlsx"] },
            files: [{ path: "deliverables/out.xlsx", base64: "invalid" }],
            refusedBy: "ok",
          },
        ],
        verify: async (task, _answer, _signal, files) => {
          const raw = files?.find(({ path }) => path === "deliverables/out.xlsx")?.base64 ?? "";
          if (!raw.startsWith(`${task.taskId}:`)) return { kind: "fail", blocking: ["ok"] };
          if (activeObj === undefined) return { kind: "pass" };
          const accuracy = raw.endsWith(":specialist")
            ? 0.92
            : raw.endsWith(":exact")
              ? 0.92 - 0.04 / 3
              : raw.endsWith(":near")
                ? 0.915
                : raw.endsWith(":above")
                  ? 0.96
                  : 0.45;
          const taskOnly = 0.6 + 0.1 * idOf(task);
          return {
            kind: "pass",
            objective: (3 * accuracy + taskOnly) / 4,
            scores: { accuracy, "flat-item": taskOnly },
          };
        },
      });
    };
    const distinctBase = await baselineRead("ex-001:baseline");
    expect(distinctBase.faults).toEqual([]);
    expect(distinctBase.notes).toEqual([matching(/^\[flat:flat-item\]/u)]);
    expect((await baselineRead("ex-001:exact")).faults).toEqual([]);
    expect((await baselineRead("ex-001:baseline", { unmeasured: true })).faults).toEqual([]);
    const reorderedBase = await baselineRead("ex-001:baseline", { baselineFirst: true });
    expect([reorderedBase.faults, reorderedBase.notes]).toEqual([[], distinctBase.notes]);
    expect((await baselineRead("ex-001:near")).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
    expect((await baselineRead("ex-001:above")).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
    expect((await baselineRead("invalid")).faults).toEqual([
      matching(/^Baseline control for ex-001 failed/u),
    ]);

    const multiObj = {
      ...UNIT,
      items: [
        { id: "ph", weight: 1 },
        { id: "cost", weight: 1 },
        { id: "stuck", weight: 1 },
      ],
    };
    const roleFormat = {
      type: "object",
      required: ["id", "role"],
      properties: { id: { type: "number" }, role: { type: "string" } },
    };
    const multiTasks = makeTasks(3, (id) => ({ k: id }));
    const runMulti = (
      perTask: Readonly<Record<string, { spec: Record<string, number>; base: Record<string, number> }>>,
      order: readonly number[] = IDS,
    ) =>
      probeRead({
        objective: multiObj,
        answerFormat: roleFormat,
        tasks: multiTasks.filter((task) => order.includes(idOf(task))),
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
        verify: async (task, answer) => {
          const rec = asRecord(answer);
          if (rec?.id !== idOf(task)) return { kind: "fail", blocking: ["ok"] };
          const scores = rec.role === "base" ? perTask[task.taskId]?.base : perTask[task.taskId]?.spec;
          if (scores === undefined) return { kind: "fail", blocking: ["ok"] };
          const ph =
            asRecord(task.hidden)?.k === idOf(task) ? (scores.ph ?? 0) : Math.max(0, (scores.ph ?? 0) - 0.2);
          const [cost, stuck] = [scores.cost ?? 0, scores.stuck ?? 0];
          return { kind: "pass", objective: (ph + cost + stuck) / 3, scores: { ph, cost, stuck } };
        },
      });
    const singlePair = await runMulti(
      { "ex-001": { spec: { ph: 0.8, cost: 0.95, stuck: 0.7 }, base: { ph: 0.81, cost: 0.3, stuck: 0.69 } } },
      [1],
    );
    expect(kindsOf(singlePair)).toEqual(["note baseline-item ph", "note ceiling stuck"]);

    const staggeredRows = {
      "ex-001": { spec: { ph: 0.85, cost: 0.95, stuck: 0.6 }, base: { ph: 0.9, cost: 0.4, stuck: 0.6 } },
      "ex-002": { spec: { ph: 0.92, cost: 0.8, stuck: 0.7 }, base: { ph: 0.7, cost: 0.8, stuck: 0.7 } },
      "ex-003": { spec: { ph: 0.9, cost: 0.85, stuck: 0.8 }, base: { ph: 0.9, cost: 0.6, stuck: 0.8 } },
    };
    const staggered = await runMulti(staggeredRows);
    expect(kindsOf(staggered)).toEqual(["note flat stuck"]);
    expect((await runMulti(staggeredRows, [3, 1, 2])).notes).toEqual(staggered.notes);

    const tradeoffOnly = await runMulti({
      "ex-001": { spec: { ph: 0.8, cost: 0.95, stuck: 0.9 }, base: { ph: 0.85, cost: 0.3, stuck: 0.6 } },
      "ex-002": { spec: { ph: 0.80999, cost: 0.95, stuck: 0.9 }, base: { ph: 0.8, cost: 0.3, stuck: 0.6 } },
      "ex-003": { spec: { ph: 0.8, cost: 0.95, stuck: 0.9 }, base: { ph: 0.82, cost: 0.3, stuck: 0.6 } },
    });
    expect(kindsOf(tradeoffOnly)).toEqual(["note baseline-item ph"]);
    expect(tradeoffOnly.notes[0]).toContain("max drop 0.00999");

    const nearFlat = await runMulti({
      "ex-001": { spec: { ph: 0.9, cost: 0.95, stuck: 0.50999 }, base: { ph: 0.5, cost: 0.3, stuck: 0.5 } },
      "ex-002": { spec: { ph: 0.9, cost: 0.95, stuck: 0.6 }, base: { ph: 0.5, cost: 0.3, stuck: 0.6 } },
      "ex-003": { spec: { ph: 0.9, cost: 0.95, stuck: 0.7 }, base: { ph: 0.5, cost: 0.3, stuck: 0.7 } },
    });
    expect(kindsOf(nearFlat)).toEqual(["note ceiling stuck", "note flat stuck"]);
    expect(nearFlat.notes.join("\n")).toContain("max 0.00999");

    const lowerRead = (baseMass: number) =>
      probeRead({
        objective: { quantity: "mass in kg", direction: "lower" },
        answerFormat: { type: "object", required: ["mass"], properties: { mass: { type: "number" } } },
        tasks: makeTasks(2),
        controls: [
          { taskId: "ex-001", answer: { task: "ex-001", mass: 10 }, refusedBy: null },
          { taskId: "ex-002", answer: { task: "ex-002", mass: 10 }, refusedBy: null },
          { taskId: "ex-001", answer: { task: "ex-001", mass: baseMass }, refusedBy: null, baseline: true },
          { taskId: "ex-001", answer: { task: "ex-001", mass: 0 }, refusedBy: "ok" },
        ],
        verify: async (task, answer) => {
          const mass = asRecord(answer)?.mass;
          return isNumber(mass) && mass > 0 && asRecord(answer)?.task === task.taskId
            ? { kind: "pass", objective: mass }
            : { kind: "fail", blocking: ["ok"] };
        },
      });
    expect((await lowerRead(10.102)).faults).toEqual([]);
    expect((await lowerRead(10.1)).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
    expect((await lowerRead(9.5)).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);

    const pairedFlatBinary = await probeRead({
      objective: {
        ...UNIT,
        items: [
          { id: "cliff", weight: 1 },
          { id: "steady", weight: 1 },
          { id: "moving", weight: 1 },
        ],
      },
      answerFormat: roleFormat,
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
      verify: async (task, answer) => {
        const rec = asRecord(answer);
        if (rec?.id !== idOf(task)) return { kind: "fail", blocking: ["ok"] };
        const own = asRecord(task.hidden)?.k === idOf(task);
        const [cliff, steady, moving] = [own ? 1 : 0, own ? 0.85 : 0.35, rec.role === "base" ? 0.4 : 0.9];
        return { kind: "pass", objective: (cliff + steady + moving) / 3, scores: { cliff, steady, moving } };
      },
    });
    expect([pairedFlatBinary.faults, kindsOf(pairedFlatBinary)]).toEqual([
      [],
      ["note binary cliff", "note flat cliff", "note flat steady"],
    ]);
    expect(pairedFlatBinary.notes.find((n) => n.startsWith("[flat:steady]"))).toContain("3 paired controls");
    expect(pairedFlatBinary.notes.find((n) => n.startsWith("[flat:steady]"))).not.toContain("probes.");

    const dupSpecRead = (scores: readonly [number, number]) =>
      probeRead({
        objective: UNIT,
        answerFormat: {
          type: "object",
          required: ["id", "score"],
          properties: { id: { type: "number" }, score: { type: "number" } },
        },
        tasks: makeTasks(2),
        controls: [
          { taskId: "ex-001", answer: { id: 1, score: scores[0] }, refusedBy: null },
          { taskId: "ex-001", answer: { id: 1, score: scores[1] }, refusedBy: null },
          { taskId: "ex-002", answer: { id: 2, score: 0.9 }, refusedBy: null },
          { taskId: "ex-001", answer: { id: 1, score: 0.34 }, refusedBy: null, baseline: true },
          { taskId: "ex-001", answer: { id: 0, score: 0 }, refusedBy: "ok" },
        ],
        verify: async (task, answer) => {
          const rec = asRecord(answer);
          return rec?.id === idOf(task) && isNumber(rec.score)
            ? { kind: "pass", objective: rec.score }
            : { kind: "fail", blocking: ["ok"] };
        },
      });
    expect((await dupSpecRead([0.32, 0.35])).faults).toEqual((await dupSpecRead([0.35, 0.32])).faults);
    expect((await dupSpecRead([0.35, 0.32])).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);

    const hiddenThrowCases: readonly [readonly JsonValue[], boolean][] = [
      [IDS.map((id) => ({ [`k${String(id)}`]: id })), false],
      [IDS.map((id) => ({ k: id })), true],
      [[1, "s", { k: 3 }], false],
    ];
    for (const [hiddens, blocking] of hiddenThrowCases) {
      const res = await probeRead({
        answerFormat: vFormat,
        tasks: makeTasks(3, (id) => hiddens[id - 1] ?? null),
        controls: [
          ...IDS.map((id) => ({ taskId: `ex-00${String(id)}`, answer: { v: id }, refusedBy: null })),
          { taskId: "ex-001", answer: { v: 0 }, refusedBy: "ok" },
        ],
        verify: async (task, answer) => {
          if (asRecord(answer)?.v !== idOf(task)) return { kind: "fail", blocking: ["ok"] };
          return JSON.stringify(task.hidden) === JSON.stringify(hiddens[idOf(task) - 1])
            ? { kind: "pass" }
            : { kind: "faulty", check: "ok", reason: "missing hidden.calibration" };
        },
      });
      const re = /^\[probe-faulty:hidden-swap:ok\] .*hidden-swap probe \(missing hidden\.calibration\)/u;
      expect(res.faults).toEqual(blocking ? [matching(re)] : []);
      expect(res.notes).toEqual(blocking ? [] : [matching(re)]);
    }
  });

  it("turns on binding, hidden, flat, binary, floor, single-task, zero-accept, and deduped-faulty edges cleanly", async () => {
    const oneItem = { ...UNIT, items: [{ id: "acc", weight: 1 }] };
    const vFormat = { type: "object", required: ["v"], properties: { v: { type: "number" } } };
    const rows: readonly [string, (matched: boolean) => number | undefined, number, string[]][] = [
      ["constant", () => 1, 1, ["fault hidden", "note flat acc"]],
      ["all or nothing", (matched) => (matched ? 1 : 0), 2, ["note binary acc"]],
      ["scored on the control alone", (matched) => (matched ? 1 : undefined), 1, ["fault hidden"]],
    ];
    for (const [world, acc, controls, kinds] of rows) {
      const read = await probeRead({
        objective: oneItem,
        answerFormat: vFormat,
        tasks: makeTasks(2, (id) => ({ k: id })),
        controls: Array.from({ length: controls }, (_, at) => ({
          taskId: `ex-00${String(at + 1)}`,
          answer: { v: at + 1 },
          refusedBy: null,
        })),
        verify: async (task, answer) => {
          if (asRecord(answer)?.v !== idOf(task)) return { kind: "fail", blocking: ["ok"] };
          const score = acc(asRecord(task.hidden)?.k === idOf(task));
          return score === undefined
            ? { kind: "pass", objective: 1 }
            : { kind: "pass", objective: score, scores: { acc: score } };
        },
      });
      expect([world, kindsOf(read).filter((kind) => TAGGED.test(kind))]).toEqual([world, kinds]);
    }

    const nFormat = { type: "object", required: ["n"], properties: { n: { type: "number" } } };
    const blind = await probeRead({
      objective: UNIT,
      answerFormat: nFormat,
      tasks: makeTasks(2, (id) => ({ k: id })),
      controls: [{ taskId: "ex-001", answer: { n: 4 }, refusedBy: null }],
      verify: async () => ({ kind: "pass", objective: 0.5 }),
    });
    expect(kindsOf(blind).filter((kind) => TAGGED.test(kind))).toEqual([
      "fault hidden",
      "fault unbound ex-001",
    ]);

    const runEdge = (tasks: readonly Task[], check: Verifier, answer?: JsonObject) =>
      probeRead({
        objective: oneItem,
        answerFormat: nFormat,
        tasks,
        controls: [{ taskId: "ex-001", answer: answer ?? { n: 4 }, refusedBy: null }],
        verify: check,
      });
    const atFloor = await runEdge(
      makeTasks(2, (id) => ({ k: id })),
      async (task) => {
        const value = asRecord(task.hidden)?.k === 1 ? 0 : TIE_TOLERANCE;
        return { kind: "pass", objective: value, scores: { acc: value } };
      },
    );
    expect(atFloor.faults.some((f) => f.includes("Swapping hidden values"))).toBe(false);

    const plain = { quantity: "score", direction: "higher" } as const;
    const partial = "fault baseline-interior ex-001";
    for (const [objective, accept, baseline, kinds] of [
      [oneItem, 1, 0.05, [partial]],
      [oneItem, 1, 0.06, []],
      [oneItem, 1, 0.94, []],
      [oneItem, 1, 0.95, [partial]],
      [plain, 1, 0.95, []],
      [{ ...UNIT, direction: "lower" }, 0, 0.95, []],
    ] as const) {
      const read = await probeRead({
        objective,
        answerFormat: nFormat,
        tasks: makeTasks(1),
        controls: [
          { taskId: "ex-001", answer: { n: accept }, refusedBy: null },
          { taskId: "ex-001", answer: { n: baseline }, refusedBy: null, baseline: true },
        ],
        verify: async (_task, answer) => {
          const n = asRecord(answer)?.n;
          if (n !== accept && n !== baseline) return { kind: "fail", blocking: ["ok"] };
          return { kind: "pass", objective: n, ...(n === accept ? { scores: { acc: n } } : {}) };
        },
      });
      const found = kindsOf(read).filter((kind) => /baseline|flat/u.test(kind));
      expect([objective, baseline, found]).toEqual([objective, baseline, [...kinds]]);
    }

    const singleTask = await runEdge(
      makeTasks(1, (id) => ({ k: id })),
      async () => ({ kind: "pass", objective: 0.5, scores: { acc: 0.5 } }),
    );
    expect(singleTask.faults.some((f) => f.includes("passed every other example task"))).toBe(false);
    expect(singleTask.notes.some((n) => n.includes("code rubric item acc"))).toBe(true);

    const zeroAccepted = await runEdge(
      makeTasks(2, (id) => ({ k: id })),
      async () => ({ kind: "fail", blocking: ["ok"] }),
    );
    expect(zeroAccepted.notes.some((n) => n.includes("code rubric item acc"))).toBe(false);

    const dupFaulty = await runEdge(
      makeTasks(3),
      async (task, answer) =>
        asRecord(answer)?.own === task.taskId
          ? { kind: "pass", objective: 0.5, scores: { acc: 0.5 } }
          : { kind: "faulty", check: "ok", reason: "boom" },
      { own: "ex-001", n: 4 },
    );
    expect(dupFaulty.faults.filter((f) => f.includes("Check ok faulted during task-swap"))).toHaveLength(1);
  });
});

describe("seeded property invariants and deliverable lookup probes", () => {
  it("conserves check tallies, preserves admission monotonicity, terminates doNothingAnswer, and is permutation-invariant", async () => {
    const rng = prng(20_261_123);
    const families = ["alpha", "beta", "gamma"] as const;

    for (let trial = 0; trial < 30; trial += 1) {
      const truthChecks: Brief["truthChecks"] = Array.from({ length: 1 + rng.int(4) }, (_, i) => ({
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
          const task = tasks.find((t) => t.taskId === c.taskId);
          failMap.set(
            key,
            truthChecks
              .filter(
                (chk) =>
                  task !== undefined &&
                  applicableTruthChecks(randBrief, task).some((a) => a.id === chk.id) &&
                  rng.int(3) === 0,
              )
              .map((chk) => chk.id),
          );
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
      return kind === 0
        ? { type: "object", required: ["a"], properties: { a: genSchema(depth - 1) } }
        : kind === 1
          ? { type: "array", minItems: rng.int(3), items: genSchema(depth - 1) }
          : { anyOf: [genSchema(depth - 1), { type: "string" }] };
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

  it("catches duplicate-basename lookup bugs without false-faulting strict checks, and flags unchecked multi-file deliverables", async () => {
    const file = textFile("recipe.json", '{"ok":true}');
    const csv = textFile("summary.csv", "k,v\n1,2\n");
    const validJsonFiles = (files: readonly AnswerFile[] | undefined) =>
      (files ?? [])
        .filter((f) => f.path.endsWith(".json"))
        .every((f) => {
          try {
            JSON.parse(f.text ?? "");
            return true;
          } catch {
            return false;
          }
        });
    const base = {
      brief: {
        correctnessContract: "check-program/v1" as const,
        objective: { quantity: "score", direction: "higher" as const },
        truthChecks: [OK_CHECK],
      },
      contract: emptyContract(),
      tasks: makeTasks(2, (id) => ({ k: id })),
      controls: [
        { taskId: "ex-001", answer: { id: 1 }, files: [file, csv], refusedBy: null },
        { taskId: "ex-002", answer: { id: 2 }, files: [file, csv], refusedBy: null },
        { taskId: "ex-001", answer: { id: 0 }, files: [], refusedBy: "ok" },
      ],
      found: () => true,
      width: 2,
    };
    const byPredicate =
      (ok: (files: readonly AnswerFile[] | undefined) => boolean): Verifier =>
      async (task, answer, _s, files) =>
        asRecord(answer)?.id === idOf(task) && ok(files)
          ? { kind: "pass", objective: 0.9 }
          : { kind: "fail", blocking: ["ok"] };
    const badPredicates: readonly ((files: readonly AnswerFile[] | undefined) => boolean)[] = [
      (files) => files?.[0]?.text === '{"ok":true}',
      (files) => files?.at(-1)?.text === "k,v\n1,2\n",
      (files) => files?.find((f) => f.path.endsWith("summary.csv"))?.text === "k,v\n1,2\n",
      (files) =>
        Object.fromEntries((files ?? []).map((f) => [f.path.split("/").at(-1) ?? "", f]))["recipe.json"]
          ?.text === '{"ok":true}',
      (files) =>
        (files ?? [])
          .filter((f) => f.path.split("/").at(-1) === "summary.csv")
          .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
          .at(-1)?.text === "k,v\n1,2\n",
      (files) =>
        (files ?? []).find((f) => f.path.split("/").at(-1) === "summary.csv")?.text === "k,v\n1,2\n" &&
        files?.at(-1)?.path.split("/").at(-1) === "summary.csv",
      (files) =>
        validJsonFiles(files) &&
        (files ?? []).find((f) => f.path.split("/").at(-1) === "summary.csv")?.text === "k,v\n1,2\n",
    ];
    const goodPredicates: readonly ((files: readonly AnswerFile[] | undefined) => boolean)[] = [
      (files) => files?.find((f) => f.path === "recipe.json")?.text === '{"ok":true}',
      (files) =>
        (files?.length ?? 0) <= 4 &&
        files?.some((f) => f.path === "recipe.json" && f.text === '{"ok":true}') === true,
      (files) =>
        files?.length === 2 && files.some((f) => f.path === "recipe.json" && f.text === '{"ok":true}'),
      (files) =>
        validJsonFiles(files) && files?.find((f) => f.path === "recipe.json")?.text === '{"ok":true}',
    ];
    const tagged = (lines: readonly string[], tag: string): readonly string[] =>
      lines
        .map(kindOf)
        .filter((kind) => kind.startsWith(`${tag} `))
        .toSorted();
    const both = ["duplicate-file ex-001", "duplicate-file ex-002"];
    for (const [predicates, expected] of [
      [badPredicates, both],
      [goodPredicates, []],
    ] as const) {
      for (const pred of predicates) {
        const result = await readChecker({ ...base, verify: byPredicate(pred) });
        expect(tagged(result.faults, "duplicate-file")).toEqual(expected);
      }
    }
    for (const [duplicate, extra, expected] of [
      [0.79, 0.80999, both],
      [0.81, 0.79, []],
      [0.79001, 0.8, []],
    ] as const) {
      const result = await readChecker({
        ...base,
        brief: { ...base.brief, objective: { ...base.brief.objective, scale: "unit" } },
        verify: async (task, answer, _signal, files = []) => {
          if (asRecord(answer)?.id !== idOf(task) || !files.some(({ path }) => path === file.path))
            return { kind: "fail", blocking: ["ok"] };
          const first = files.find(({ path }) => path.endsWith(file.path));
          if (first !== undefined && first.path < file.path) return { kind: "pass", objective: duplicate };
          return { kind: "pass", objective: files.some(({ path }) => path.includes("/")) ? extra : 0.8 };
        },
      });
      expect(tagged(result.faults, "duplicate-file")).toEqual(expected);
    }

    const wsTasks = makeTasks(3);
    const wsBrief: Brief = { correctnessContract: "check-program/v1", truthChecks: [OK_CHECK] };
    const wsControls: Control[] = wsTasks.map(({ taskId }, index) => {
      const paths = ["a.csv", "b.csv", "c.csv"].slice(0, 3 - index);
      const files = paths.toReversed().map((path) => textFile(path, "ok\n"));
      return { taskId, answer: { files: paths }, files, refusedBy: null };
    });
    wsControls.push({ taskId: "ex-001", answer: { files: [] }, files: [], refusedBy: "ok" });
    const omitted = ["ex-001:a.csv", "ex-001:b.csv", "ex-001:c.csv", "ex-002:a.csv", "ex-002:b.csv"];
    for (const [contract, expected] of [
      [emptyContract(), omitted],
      [emptyContract({ type: "object" }), []],
    ] as const) {
      const unchecked = await readChecker({
        brief: wsBrief,
        contract,
        tasks: wsTasks,
        controls: wsControls,
        found: () => true,
        width: 2,
        verify: async (_task, answer, _signal, files = []) => {
          const paths = files.map(({ path }) => path).toSorted();
          return paths.length > 0 && sameJsonValue(asRecord(answer)?.files, paths)
            ? { kind: "pass" }
            : { kind: "fail", blocking: ["ok"] };
        },
      });
      expect(tagged(unchecked.notes, "unchecked-file")).toEqual(
        expected.map((path) => `unchecked-file ${path}`),
      );
    }

    const bothChecked = await readChecker({
      brief: wsBrief,
      contract: emptyContract(),
      tasks: wsTasks.slice(0, 2),
      controls: wsControls.filter(({ taskId }) => taskId !== "ex-003"),
      found: () => true,
      width: 2,
      verify: async (_task, _answer, _signal, files) => {
        const names = new Set((files ?? []).map(({ path }) => path));
        return names.has("a.csv") && names.has("b.csv")
          ? { kind: "pass" }
          : { kind: "fail", blocking: ["ok"] };
      },
    });
    expect(tagged(bothChecked.notes, "unchecked-file")).toEqual(["unchecked-file ex-001:c.csv"]);
  });

  it("accepts graded swaps that lose credit, rejects constant scorers, and catches missing required witness files while allowing optional extras", async () => {
    const UNIT = { quantity: "score", direction: "higher", scale: "unit" } as const;
    const forecastTasks: Task[] = [
      { taskId: "east", family: "Forecast", publicInput: { id: "east" }, hidden: { target: 1 } },
      { taskId: "west", family: "Forecast", publicInput: { id: "west" }, hidden: { target: 0 } },
    ];
    const forecastControls: Control[] = forecastTasks.flatMap((t) => {
      const target = Number(asRecord(t.hidden)?.target ?? 0);
      return [
        { taskId: t.taskId, answer: { forecast: target }, refusedBy: null },
        { taskId: t.taskId, answer: { forecast: 2 }, refusedBy: "ok" },
        { taskId: t.taskId, answer: { forecast: 0.5 }, baseline: true, refusedBy: null },
      ];
    });
    const forecastBrief: Brief = {
      correctnessContract: "check-program/v1",
      objective: UNIT,
      truthChecks: [OK_CHECK],
    };
    const score =
      (constant: boolean): Verifier =>
      async (t, a) => {
        const f = asRecord(a)?.forecast;
        if (!isNumber(f) || f < 0 || f > 1) return { kind: "fail", blocking: ["ok"] };
        const target = Number(asRecord(t.hidden)?.target ?? 0);
        return { kind: "pass", objective: constant ? 1 : 1 - (f - target) ** 2 };
      };
    const good = await readChecker({
      contract: emptyContract(undefined, UNIT),
      brief: forecastBrief,
      tasks: forecastTasks,
      controls: forecastControls,
      found: () => true,
      width: 2,
      verify: score(false),
    });
    expect(good.faults).toEqual([]);
    const broken = await readChecker({
      contract: emptyContract(undefined, UNIT),
      brief: forecastBrief,
      tasks: forecastTasks,
      controls: forecastControls.filter((c) => c.baseline !== true),
      found: () => true,
      width: 2,
      verify: score(true),
    });
    expect(broken.faults.filter((f) => f.startsWith("[unbound:"))).toHaveLength(2);
    const unequal = await readChecker({
      contract: emptyContract(undefined, UNIT),
      brief: forecastBrief,
      tasks: forecastTasks,
      controls: forecastControls.filter((c) => c.baseline !== true),
      found: () => true,
      width: 2,
      verify: async (t, a) => {
        const f = asRecord(a)?.forecast;
        if (!isNumber(f) || f < 0 || f > 1) return { kind: "fail", blocking: ["ok"] };
        const ceil = t.taskId === "east" ? 0.6 : 0.9;
        const target = Number(asRecord(t.hidden)?.target ?? 0);
        return { kind: "pass", objective: ceil - 0.2 * Math.abs(f - target) };
      },
    });
    expect(unequal.faults.filter((f) => f.startsWith("[unbound:"))).toEqual([]);

    const csvOnly: Verifier = async (_t, answer, _s, files = []) =>
      files.some(({ path }) => path === "summary.csv") &&
      sameJsonValue(asRecord(answer)?.files, files.map(({ path }) => path).toSorted())
        ? { kind: "pass", objective: 1 }
        : { kind: "fail", blocking: ["ok"] };
    const mkFile = (path: string, text: string): AnswerFile => ({
      path,
      text,
      base64: Buffer.from(text, "utf8").toString("base64"),
    });
    const reqTask: Task = {
      taskId: "t-req",
      family: "analysis",
      publicInput: {
        files: [{ path: "INSTRUCTION.md", text: "Deliver summary.csv. Optionally add note.md." }],
      },
      hidden: null,
    };
    const signal = new AbortController().signal;
    const verdict = { kind: "pass" as const, objective: 0.9 };
    const advised = await probeWitnessFiles({
      contract: emptyContract(undefined, UNIT),
      verify: csvOnly,
      task: reqTask,
      witness: {
        answer: { files: ["note.md", "summary.csv"] },
        files: [mkFile("summary.csv", "a,1"), mkFile("note.md", "opt")],
      },
      verdict,
      signal,
    });
    expect(advised.fault).toBeNull();
    expect(advised.retry).toBeNull();
    expect(advised.notes.join("\n")).toContain("[unchecked-file:t-req:note.md]");
    const emptyPass = await probeWitnessFiles({
      contract: emptyContract(undefined, UNIT),
      verify: async () => ({ kind: "pass", objective: 1 }),
      task: reqTask,
      witness: { answer: { files: ["summary.csv"] }, files: [mkFile("summary.csv", "a,1")] },
      verdict,
      signal,
    });
    expect(emptyPass.fault).toContain("[files:t-req]");
    const offline = { kind: "non-result", reason: "sandbox offline" } as const;
    const files = [mkFile("summary.csv", "a,1"), mkFile("note.md", "opt")];
    for (const [contract, given, when, retry] of [
      [emptyContract(undefined, UNIT), files, 0, offline.reason],
      [emptyContract(undefined, UNIT), files, 1, offline.reason],
      [emptyContract(undefined, UNIT), [], 0, null],
      [emptyContract({ type: "object" }, UNIT), files, 0, null],
    ] as const) {
      const outage: Verifier = async (_t, _a, _s, held = []) =>
        held.length === when ? offline : { kind: "fail", blocking: ["ok"] };
      const witness = { answer: { files: given.map(({ path }) => path) }, files: given };
      expect(
        await probeWitnessFiles({ contract, verify: outage, task: reqTask, witness, verdict, signal }),
      ).toEqual({ fault: null, retry, notes: [] });
    }
  });
});
