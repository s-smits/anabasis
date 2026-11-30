// Behavioural, boundary, and seeded property-based tests for checker acceptance
// (`src/kernel/acceptance.ts`): control tallies, instruments and admission, do-nothing schemas,
// cross-example and hidden-value probes (`probeReading`), and frozen checker departure.
import { describe, expect, it } from "bun:test";
import {
  AUTHOR,
  authoredFaults,
  type Control,
  departure,
  doNothingFaults,
  JUDGE,
  type Read,
  readChecker,
  unadmitted,
} from "../src/kernel/acceptance.ts";
import type { Contract } from "../src/kernel/contract.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import {
  applicableTruthChecks,
  type Brief,
  decides,
  type Task,
  type Verdict,
  type Verifier,
} from "../src/kernel/verify.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "../src/meta/json-shape.ts";
import { capturedJsonStringify } from "../src/meta/json-runtime.ts";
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

    // Wrong label, flaky verdict, and accidental refusal without a naming reject control.
    let calls = 0;
    const flaky: Verifier = async (task, answer) =>
      asRecord(answer)?.flaky === true && calls++ === 0
        ? { kind: "fail", blocking: ["mass"] }
        : verify(task, answer);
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

    // Missing tool and unrun check: a faulty check is named missing and `could not run`, never `refused
    // nothing` or `let nothing pass`.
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

    // Host-forwarded objectiveTools stay author-decided while still faulting when missing; pack-installed engines clear authoredFaults.
    const pyObj: Brief = { ...measured, objectiveTools: ["python3"] };
    const pyHost = await reading({
      ...sound,
      brief: pyObj,
      verify: weighed,
      found: (t) => (t === "python3" ? "host" : "pack"),
    });
    expect(pyHost.checks.at(-1)).toMatchObject({ id: "objective", instrument: AUTHOR, missing: [] });
    expect(authoredFaults(pyHost.checks, new Set(["span"]))).toEqual([
      matching(/objective.*--admit objective/u),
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

    // Unformed schema emits a note, not a do-nothing fault.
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

    // Escaped local `$ref` paths, shared sibling refs, recursive local cycle, and non-local `$id` self-ref.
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
const fileText = (files: readonly AnswerFile[] | undefined) =>
  files?.[0] === undefined ? null : Buffer.from(files[0].base64, "base64").toString();

describe("what the probes find each input does (probeReading)", () => {
  const FIELDS = ["$.note", "$.flags[].ok", "$.flags[].why", "$.comment"] as const;
  const TABLE = "x\n1\n";
  const DIMS = {
    task: ["bound", "partial", "unbound"],
    hidden: ["valid", "objective", "unread", "same", "none", "non-result"],
    files: ["none", "empty", "unread", "presence", "header", "rows", "one line"],
    judge: ["code", "mixed", "judged"],
  } as const;
  type World = { [K in keyof typeof DIMS]: (typeof DIMS)[K][number] } & {
    readonly reads: ReadonlySet<string>;
    readonly note: "seen" | "empty" | "one letter" | "two letters";
  };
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
      const fields = asRecord(answer);
      const v = fields?.v;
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
      const last = asRecord(Array.isArray(fields?.flags) ? fields.flags.at(-1) : null);
      const read = [fields?.note, last?.ok, last?.why, fields?.comment ?? null].filter((_, at) =>
        world.reads.has(FIELDS[at] ?? ""),
      );
      const objective =
        id / 10 +
        (world.hidden === "objective" && k === id ? 0.3 : 0) +
        0.02 * capturedJsonStringify(read).length;
      return world.judge === "mixed"
        ? { kind: "pass", objective, scores: { acc: objective } }
        : { kind: "pass", objective };
    };
  const readWorld = (world: World, answers?: ReadonlyMap<string, string>) => {
    const note = { seen: "seen", empty: "", "one letter": "seen", "two letters": "seen" }[world.note];
    const minLength = { seen: 0, empty: 0, "one letter": 1, "two letters": 2 }[world.note];
    const table = world.files === "one line" ? "x" : TABLE;
    const files =
      world.files === "none"
        ? undefined
        : world.files === "empty"
          ? []
          : [{ path: "table.csv", base64: btoa(table), text: table }];
    const control = (id: number, v: string): Control => ({
      taskId: `ex-00${String(id)}`,
      answer: {
        v,
        note,
        flags: [
          { ok: true, why: "a" },
          { ok: false, why: "bc" },
        ],
      },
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
          properties: {
            v: { type: "string" },
            note: { type: "string", minLength },
            flags: { type: "array" },
            comment: { type: "string" },
          },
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
      ...keyIfDefined("answers", answers),
    });
  };
  const expected = (world: World): string[] => {
    const judged = world.judge !== "code";
    const coded = world.judge !== "judged";
    const hiddenBlind = world.hidden === "unread" || (world.hidden === "objective" && !coded);
    const unread = FIELDS.filter(
      (field) => !world.reads.has(field) && !(field === "$.note" && world.note === "two letters"),
    );
    return [
      ...(world.task === "unbound" ? IDS.map((id) => `fault unbound ex-00${String(id)}`) : []),
      ...(hiddenBlind ? [judged ? "note hidden" : "fault hidden"] : []),
      ...(world.files === "unread" ? ["fault files"] : []),
      ...(world.files === "presence" || world.files === "header" ? ["note contents"] : []),
      ...(coded ? unread.map((field) => `note fields ${field}`) : []),
    ].toSorted();
  };

  it("names exactly the planted blindness in every world of task, hidden, files and judge, each with sampled field reads", async () => {
    const rng = prng(20_261_130);
    const notes = ["seen", "empty", "one letter", "two letters"] as const;
    const worlds = DIMS.task.flatMap((task) =>
      DIMS.hidden.flatMap((hidden) =>
        DIMS.files.flatMap((files) =>
          DIMS.judge.map(
            (judge): World => ({
              task,
              hidden,
              files,
              judge,
              reads: new Set(FIELDS.filter(() => rng.int(2) === 0)),
              note: rng.pick(notes),
            }),
          ),
        ),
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
      "note contents",
      "note fields",
      "note hidden",
    ]);
    const keyOf = (kind: string) => kind.split(" ").slice(1).join(":");
    const answering = await Promise.all(
      seen
        .filter((_, at) => at % 3 === 0)
        .map(async ([world, kinds]) => {
          const told = kinds.filter(() => rng.int(2) === 0);
          const answers = new Map(
            [...told, "fault stale"].map((kind) => [keyOf(kind), "the exam is sound here"] as const),
          );
          const read = await readWorld(world, answers);
          const answered = read.answered.map(({ finding, why }) => `${finding} ${why}`).toSorted();
          const excused = told.filter((kind) => kind.startsWith("note "));
          const owed: [string[], string[]] = [
            [...kinds.filter((kind) => !excused.includes(kind)), "note answers"].toSorted(),
            excused.map((kind) => `${keyOf(kind)} the exam is sound here`).toSorted(),
          ];
          return [world, [kindsOf(read), answered], owed] as const;
        }),
    );
    for (const [world, got, owed] of answering) expect([world, got]).toEqual([world, owed]);
  });
});

describe("what an objective forgives (toleranceNotes)", () => {
  const truths = [1.5, 2.5, 3.5];
  const DIMS = {
    accuracy: ["smooth", "plateau", "rewards error", "unread"],
    interval: ["honest", "coverage only", "width only", "unread"],
  } as const;
  type World = { [K in keyof typeof DIMS]: (typeof DIMS)[K][number] };
  const checker =
    ({ accuracy, interval }: World): Verifier =>
    async (task, answer) => {
      const t = Number(asRecord(task.hidden)?.t);
      const fields = asRecord(answer);
      const ci = asRecord(fields?.ci);
      const [effect, lo, hi] = [fields?.effect, ci?.lo, ci?.hi];
      if (!isNumber(effect) || !isNumber(lo) || !isNumber(hi) || Math.abs(effect - t) >= 0.9 || lo > hi) {
        return { kind: "fail", blocking: ["ok"] };
      }
      const err = Math.abs(effect - t) / t;
      const covers = lo <= t && t <= hi;
      const sharp = Math.min(1, 0.4 / Math.max(hi - lo, 1e-9));
      const scored = {
        smooth: Math.max(0, 1 - 2 * err),
        plateau: err <= 0.3 ? 1 : 0,
        "rewards error": Math.min(1, 2 * err),
        unread: 1,
      }[accuracy];
      const width = {
        honest: covers ? sharp : 0,
        "coverage only": covers ? 1 : 0,
        "width only": sharp,
        unread: 1,
      }[interval];
      return { kind: "pass", objective: 0.7 * scored + 0.3 * width };
    };
  const readWorld = (world: World) =>
    readChecker({
      brief: {
        correctnessContract: "check-program/v1",
        objective: { quantity: "score", direction: "higher", scale: "unit" },
        truthChecks: [OK_CHECK],
      },
      contract: {
        answerFormat: {
          type: "object",
          required: ["effect", "ci"],
          properties: {
            effect: { type: "number" },
            ci: { type: "object", properties: { lo: { type: "number" }, hi: { type: "number" } } },
          },
        },
        conventions: "",
        rules: [],
        scope: "",
      },
      verify: checker(world),
      tasks: truths.map((t, i) => ({
        taskId: `ex-00${String(i + 1)}`,
        family: "f",
        publicInput: { id: i + 1 },
        hidden: { t },
      })),
      controls: [
        ...truths.map((t, i) => ({
          taskId: `ex-00${String(i + 1)}`,
          answer: { effect: t, ci: { lo: t - 0.1, hi: t + 0.3 } },
          refusedBy: null,
        })),
        { taskId: "ex-001", answer: { effect: -100, ci: { lo: -101, hi: -99 } }, refusedBy: "ok" },
      ],
      found: () => true,
      width: 2,
    });
  // A quarter's shift stays inside a plateau or an unread accuracy and gains on a rewarded error; halving
  // the lower bound only widens the interval (seen by width alone), collapsing it uncovers the truth (seen
  // by coverage alone), and widening it by a million is seen by width alone.
  const expected = ({ accuracy, interval }: World): string[] =>
    [
      ...(accuracy === "plateau" || accuracy === "unread" ? ["note plateau $.effect"] : []),
      ...(accuracy === "rewards error" ? ["note rewarded $.effect"] : []),
      ...(interval === "width only" || interval === "unread" ? ["note collapsed"] : []),
      ...(interval === "coverage only" || interval === "unread"
        ? ["note widened", "note fields $.ci.lo"]
        : []),
    ].toSorted();

  it("names exactly the planted forgiveness in every pairing of accuracy and interval scoring", async () => {
    for (const accuracy of DIMS.accuracy) {
      for (const interval of DIMS.interval) {
        const world = { accuracy, interval };
        expect([world, kindsOf(await readWorld(world))]).toEqual([world, expected(world)]);
      }
    }
  });

  it("widens each interval as far as its own bounds admit: a proportion to [0, 1], an effect above its minimum by its width", async () => {
    const shares = [0.3, 0.5, 0.6];
    const share = { type: "number", minimum: 0, maximum: 1 };
    const hedgesOf = async (reads: "neither" | "ci" | "effect") =>
      kindsOf(
        await readChecker({
          brief: {
            correctnessContract: "check-program/v1",
            objective: { quantity: "score", direction: "higher", scale: "unit" },
            truthChecks: [OK_CHECK],
          },
          contract: {
            answerFormat: {
              type: "object",
              required: ["ci", "effect"],
              properties: {
                ci: { type: "object", properties: { lo: share, hi: share } },
                effect: {
                  type: "object",
                  properties: { lo: { type: "number", minimum: 1 }, hi: { type: "number" } },
                },
              },
            },
            conventions: "",
            rules: [],
            scope: "",
          },
          verify: async (task, answer) => {
            const p = Number(asRecord(task.hidden)?.p);
            const [ci, effect] = [asRecord(asRecord(answer)?.ci), asRecord(asRecord(answer)?.effect)];
            const [lo, hi, low, high] = [ci?.lo, ci?.hi, effect?.lo, effect?.hi];
            if (!isNumber(lo) || !isNumber(hi) || !isNumber(low) || !isNumber(high) || lo > hi) {
              return { kind: "fail", blocking: ["ok"] };
            }
            const sharp = Math.min(
              1,
              reads === "ci" ? 0.55 / (hi - lo) : 1,
              reads === "effect" ? 0.6 / (high - low) : 1,
            );
            return { kind: "pass", objective: lo <= p && p <= hi ? sharp : 0 };
          },
          tasks: shares.map((p, at) => ({
            taskId: `ex-00${String(at + 1)}`,
            family: "f",
            publicInput: { id: at + 1 },
            hidden: { p },
          })),
          controls: [
            ...shares.map((p, at) => ({
              taskId: `ex-00${String(at + 1)}`,
              answer: { ci: { lo: p - 0.15, hi: p + 0.4 }, effect: { lo: 1.2, hi: 1.8 } },
              refusedBy: null,
            })),
            {
              taskId: "ex-001",
              answer: { ci: { lo: 0.9, hi: 0.1 }, effect: { lo: 1.2, hi: 1.8 } },
              refusedBy: "ok",
            },
          ],
          found: () => true,
          width: 2,
        }),
      ).filter((kind) => /collapsed|widened/u.test(kind));
    expect([await hedgesOf("neither"), await hedgesOf("ci"), await hedgesOf("effect")]).toEqual([
      ["note widened"],
      [],
      [],
    ]);
  });
});

describe("flat and binary rubric items", () => {
  it("notes an item flat or binary across controls and probes, and nothing before a probe has passed", async () => {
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
    // Accuracy 0 against 0.01 moves the weighted objective by under the floor, so hidden values read as blind.
    const rows: readonly [readonly [number, number], string[]][] = [
      [[0.2, 0.9], ["note flat flat-item"]],
      [
        [0.01, 0.99],
        ["note binary accuracy", "note flat flat-item"],
      ],
      [
        [0, 0.01],
        ["fault hidden", "note binary accuracy", "note flat flat-item"],
      ],
    ];
    for (const [span, kinds] of rows) {
      expect([span, kindsOf(await rubricRead(hiddens, span))]).toEqual([span, kinds]);
    }
    expect(kindsOf(await rubricRead([null, null, null], [0.2, 0.9]))).toEqual([]);
  });
});

describe("the edges each probe turns on", () => {
  const UNIT = { quantity: "score", direction: "higher", scale: "unit" } as const;
  const own = (task: Task, answer: JsonValue | undefined) => asRecord(answer)?.v === idOf(task);
  const edgeRead = (
    checker: Verifier,
    answers: readonly JsonObject[],
    properties: JsonObject = {},
    objective: Brief["objective"] | null = UNIT,
  ) =>
    readChecker({
      brief: {
        correctnessContract: "check-program/v1",
        ...keyIfDefined("objective", objective ?? undefined),
        truthChecks: [OK_CHECK],
      },
      contract: {
        answerFormat: {
          type: "object",
          required: ["v"],
          properties: { v: { type: "number" }, ...properties },
        },
        conventions: "",
        rules: [],
        scope: "",
      },
      verify: checker,
      tasks: answers.map((_, at) => ({
        taskId: `ex-00${String(at + 1)}`,
        family: "f",
        publicInput: { id: at + 1 },
        hidden: null,
      })),
      controls: answers.map((answer, at) => ({
        taskId: `ex-00${String(at + 1)}`,
        answer: { v: at + 1, ...answer },
        refusedBy: null,
      })),
      found: () => true,
      width: 2,
    });
  const TAGGED = /^(fault|note) (?!unknown)/u;
  const kindsLike = async (read: ReturnType<typeof readChecker>, pattern: RegExp) =>
    kindsOf(await read).filter((kind) => pattern.test(kind));

  it("changes each leaf within its format, and reads moved, plateaued and rewarded fields by the comparison's floor", async () => {
    const leaves = { count: 3, zero: 0, tag: "x", gap: null };
    const formats = {
      count: { type: "integer" },
      zero: { type: "number", maximum: 1 },
      tag: { type: "string", minLength: 1 },
    };
    const kept = (answer: JsonValue | undefined) => {
      const { count, zero, tag } = asRecord(answer) ?? {};
      return { count, untouched: zero === 0 && tag === "x" };
    };
    const verifiers: readonly [string, Verifier, Brief["objective"] | null, string[]][] = [
      [
        "reads none",
        async (task, answer) =>
          own(task, answer) ? { kind: "pass", objective: 0.5 } : { kind: "fail", blocking: ["ok"] },
        UNIT,
        ["note fields $.count", "note fields $.tag", "note fields $.zero"],
      ],
      [
        "reads all",
        async (task, answer) => {
          const { count, untouched } = kept(answer);
          return own(task, answer) && untouched && count === 3
            ? { kind: "pass", objective: 0.5 }
            : { kind: "fail", blocking: ["ok"] };
        },
        UNIT,
        [],
      ],
      [
        "unmeasured",
        async (task, answer) => {
          const { count, untouched } = kept(answer);
          return own(task, answer) && untouched && isNumber(count) && count >= 2
            ? { kind: "pass" }
            : { kind: "fail", blocking: ["ok"] };
        },
        null,
        [],
      ],
      [
        "rewards a quarter's error by the floor exactly",
        async (task, answer) => {
          const { count, untouched } = kept(answer);
          if (!own(task, answer) || !untouched) return { kind: "fail", blocking: ["ok"] };
          return { kind: "pass", objective: count === 3 ? 0 : count === 1 ? 0.5 : 0.01 };
        },
        UNIT,
        ["note rewarded $.count"],
      ],
    ];
    for (const [world, checker, objective, kinds] of verifiers) {
      const got = await kindsLike(
        edgeRead(checker, [leaves, leaves], formats, objective),
        /fields|plateau|rewarded/u,
      );
      expect([world, got]).toEqual([world, kinds]);
    }
  });

  it("reads a field as unread when its check holds only a bound that halving keeps, as the note says", async () => {
    const halves: readonly [JsonObject, number][] = [
      [{ n: { type: "integer" } }, 4],
      [{ n: { type: "number" } }, 1.5],
    ];
    for (const [properties, n] of halves) {
      const atLeastHalf: Verifier = async (task, answer) => {
        const got = asRecord(answer)?.n;
        return own(task, answer) && isNumber(got) && got >= n / 2
          ? { kind: "pass", objective: 0.5 }
          : { kind: "fail", blocking: ["ok"] };
      };
      const got = await kindsLike(edgeRead(atLeastHalf, [{ n }, { n }], properties), /fields/u);
      expect([n, got]).toEqual([n, ["note fields $.n"]]);
    }
  });

  it("hedges every interval shape and leaves every other pair alone, and counts kept controls by the floor", async () => {
    const DECOYS = {
      back: { lo: 3, hi: 1 },
      str: { lo: "1", hi: 2 },
      mixed: { lo: 1, hi: "5" },
      odd_ci: [1, 2, 3],
      back_ci: [3, 1],
      str_ci: [1, "5"],
    };
    const pair = (value: JsonValue): [number, number] | null => {
      const [lo, hi] = Array.isArray(value) ? value : [asRecord(value)?.lo, asRecord(value)?.hi];
      return isNumber(lo) && isNumber(hi) ? [lo, hi] : null;
    };
    const covering =
      (intervalOf: (answer: JsonObject) => JsonValue): Verifier =>
      async (task, answer) => {
        const fields = asRecord(answer) ?? {};
        const t = idOf(task) + 0.5;
        const span = pair(intervalOf(fields) ?? null);
        const intact = Object.entries(DECOYS).every(
          ([key, decoy]) => capturedJsonStringify(fields[key] ?? null) === capturedJsonStringify(decoy),
        );
        return own(task, answer) && intact && span !== null && span[0] <= t && t <= span[1]
          ? { kind: "pass", objective: 0.5 }
          : { kind: "fail", blocking: ["ok"] };
      };
    const t = (at: number) => at + 1.5;
    const placings: readonly [
      string,
      (at: number) => JsonObject,
      (answer: JsonObject) => JsonValue,
      JsonObject,
    ][] = [
      [
        "nested in a list",
        (at) => ({ est: [{ lo: t(at) - 0.1, hi: t(at) + 0.3 }] }),
        ({ est }) => (Array.isArray(est) ? (est[0] ?? null) : null),
        {},
      ],
      ["a pair under a ci key", (at) => ({ ci: [t(at) - 0.1, t(at) + 0.3] }), ({ ci }) => ci ?? null, {}],
      ["a point as bounds", (at) => ({ lo: t(at), hi: t(at) }), (fields) => fields, {}],
      ["a point as a pair", (at) => ({ ci: [t(at), t(at)] }), ({ ci }) => ci ?? null, {}],
      [
        "bounds above zero",
        (at) => ({ ci: { lo: t(at) - 0.1, hi: t(at) + 0.3 } }),
        ({ ci }) => ci ?? null,
        {
          ci: { type: "object", properties: { lo: { type: "number", minimum: 0 }, hi: { type: "number" } } },
        },
      ],
      [
        "bounds summing below zero, no lower than -100",
        (at) => ({ ci: { lo: t(at) - 10, hi: t(at) + 0.3 } }),
        ({ ci }) => ci ?? null,
        { ci: { type: "object", properties: { lo: { type: "number", minimum: -100 } } } },
      ],
      [
        "bounds no lower than -10",
        (at) => ({ ci: { lo: -9, hi: t(at) + 0.3 } }),
        ({ ci }) => ci ?? null,
        { ci: { type: "object", properties: { lo: { type: "number", minimum: -10 } } } },
      ],
      [
        "bounds no higher than 10",
        (at) => ({ ci: { lo: t(at) - 0.1, hi: 9.9 } }),
        ({ ci }) => ci ?? null,
        { ci: { type: "object", properties: { hi: { type: "number", maximum: 10 } } } },
      ],
      [
        "bounds between 0 and 3",
        () => ({ ci: { lo: 0.2, hi: 2.9 } }),
        ({ ci }) => ci ?? null,
        {
          ci: {
            type: "object",
            properties: { lo: { type: "number", minimum: 0 }, hi: { type: "number", maximum: 3 } },
          },
        },
      ],
    ];
    for (const [placing, answerAt, intervalOf, properties] of placings) {
      const answers = [0, 1].map((at) => ({ ...answerAt(at), ...DECOYS }));
      const got = await kindsLike(edgeRead(covering(intervalOf), answers, properties), /collapsed|widened/u);
      expect([placing, got]).toEqual([placing, ["note widened"]]);
    }
    const lowOf = (task: Task) => idOf(task) + 0.4;
    const millionBelow: Verifier = async (task, answer) => {
      const span = pair(asRecord(answer)?.ci ?? null);
      return own(task, answer) && span !== null && span[0] >= lowOf(task) - 1e6 && span[0] <= lowOf(task)
        ? { kind: "pass", objective: 0.5 }
        : { kind: "fail", blocking: ["ok"] };
    };
    const lows = [0, 1].map((at) => ({ ci: [t(at) - 0.1, t(at) + 0.3] }));
    expect(await kindsLike(edgeRead(millionBelow, lows), /widened/u)).toEqual(["note widened"]);
    const narrowing =
      (drops: readonly number[]): Verifier =>
      async (task, answer) => {
        const span = pair(asRecord(answer)?.ci ?? null);
        if (!own(task, answer) || span === null) return { kind: "fail", blocking: ["ok"] };
        return {
          kind: "pass",
          objective: span[1] - span[0] > 0.41 ? 0.02 - (drops[idOf(task) - 1] ?? 0) : 0.02,
        };
      };
    const intervals = [0, 1, 2].map((at) => ({ ci: { lo: t(at) - 0.1, hi: t(at) + 0.3 } }));
    const widths: readonly [readonly number[], string[]][] = [
      [[0.01, 0.01, 0.01], []],
      [[0, 0.5, 0.5], ["note widened"]],
    ];
    for (const [drops, kinds] of widths) {
      expect([drops, await kindsLike(edgeRead(narrowing(drops), intervals), /widened/u)]).toEqual([
        drops,
        kinds,
      ]);
    }
  });

  it("binds, blinds, flattens and binarises on the fewest probes that can show it", async () => {
    const items = { ...UNIT, items: [{ id: "acc", weight: 1 }] };
    const scoredBy =
      (acc: (n: JsonValue | undefined) => number | undefined): Verifier =>
      async (task, answer) => {
        const score = acc(asRecord(answer)?.n);
        if (!own(task, answer)) return { kind: "fail", blocking: ["ok"] };
        return score === undefined
          ? { kind: "pass", objective: 1 }
          : { kind: "pass", objective: score, scores: { acc: score } };
      };
    const rows: readonly [string, (n: JsonValue | undefined) => number | undefined, string[]][] = [
      ["constant", () => 1, ["note fields $.n", "note flat acc"]],
      ["all or nothing", (n) => (n === 4 ? 1 : 0), ["note binary acc"]],
      ["scored on the control alone", (n) => (n === 4 ? 1 : undefined), []],
    ];
    for (const [world, acc, kinds] of rows) {
      const got = await kindsLike(
        edgeRead(scoredBy(acc), [{ n: 4 }], { n: { type: "number" } }, items),
        TAGGED,
      );
      expect([world, got]).toEqual([world, kinds]);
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
      "note fields $.n",
    ]);
  });
});

describe("seeded property invariants", () => {
  it("conserves check tallies, preserves admission monotonicity, terminates doNothingAnswer, and is permutation-invariant", async () => {
    const rng = prng(20_261_123);
    const families = ["alpha", "beta", "gamma"] as const;

    // 1. Check-tally conservation across 30 random briefs, tasks and controls.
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
      const detVerify: Verifier = async (task, answer): Promise<Verdict> => {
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

      // Permutation symmetry, on the first 15 trials.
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

    // 2. doNothingAnswer termination across 30 random schemas, some with a self-cycle in `$defs`.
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
        expect(doNothingFaults(out.rejected)).toHaveLength(
          out.rejected.filter(({ verdict }) => verdict.kind !== "fail").length,
        );
      } else {
        expect(out.rejected).toEqual([]);
      }
    }
  });
});
