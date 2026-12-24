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
import {
  applicableTruthChecks,
  type Brief,
  decides,
  type Task,
  type Verifier,
  type VerifyResult,
} from "../src/kernel/verify.ts";
import { sameJsonValue } from "../src/meta/digest.ts";
import {
  asRecord,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
} from "../src/meta/json-shape.ts";
import { logged } from "./helpers/logged.ts";
import { matching } from "./helpers/matchers.ts";

type Check = Brief["truthChecks"][number];
type Files = readonly AnswerFile[];
type Objective = NonNullable<Brief["objective"]>;

const truth = (id: string, rule: string, execution: Partial<Check["execution"]> = {}): Check => ({
  id,
  citedDecisionIds: [rule],
  execution: {
    families: "all",
    artifactPaths: ["$"],
    publicInputPaths: [],
    hidden: "none",
    evidence: { kind: "authored" },
    ...execution,
  },
});
const briefOf = (truthChecks: Brief["truthChecks"], objective?: Objective): Brief => ({
  correctnessContract: "check-program/v1",
  ...keyIfDefined("objective", objective),
  truthChecks,
});
const FE = { kind: "external", requiredToolIds: ["fe"] } as const;
const SPAN = truth("span", "r2", { families: ["roof"] });
const BRIEF = briefOf([truth("mass", "r1", { evidence: FE }), SPAN]);
const OK_CHECK = truth("ok", "r1", { hidden: "whole" });

const emptyContract = (answerFormat?: JsonObject, objective?: Objective): Contract => ({
  ...keyIfDefined("answerFormat", answerFormat),
  ...keyIfDefined("objective", objective),
  conventions: "",
  rules: [],
  scope: "",
});
const needs = (types: Readonly<Record<string, JsonObject | string>>): JsonObject => ({
  type: "object",
  required: Object.keys(types),
  properties: Object.fromEntries(
    Object.entries(types).map(([key, type]) => [key, isString(type) ? { type } : type]),
  ),
});
const HEAVY = emptyContract(needs({ mass: { type: "number", minimum: 11 } }));

const ROOF: Task = { taskId: "roof-1", family: "roof", publicInput: null, hidden: null };
const MAST: Task = { taskId: "mast-1", family: "mast", publicInput: null, hidden: null };
const onRoof = (answer: JsonObject, refusedBy: string | null = null, files?: Files): Control => ({
  taskId: "roof-1",
  answer,
  ...keyIfDefined("files", files),
  refusedBy,
});
const SOUND: Control[] = [
  onRoof({ mass: 5 }),
  onRoof({ mass: 50 }, "mass"),
  onRoof({ mass: 5, span: 1 }, "span"),
  { taskId: "mast-1", answer: { mass: 5 }, refusedBy: null },
];

const IDS = [1, 2, 3] as const;
const ex = (id: number) => `ex-00${String(id)}`;
const accept = (id: number, answer: JsonObject, files?: Files): Control => ({
  taskId: ex(id),
  answer,
  ...keyIfDefined("files", files),
  refusedBy: null,
});
const refuse = (id: number, answer: JsonObject, files?: Files): Control => ({
  ...accept(id, answer, files),
  refusedBy: "ok",
});
const baseline = (id: number, answer: JsonObject, files?: Files): Control => ({
  ...accept(id, answer, files),
  baseline: true,
});
const makeTasks = (count: number, hiddenAt: (id: number) => JsonValue = () => null): Task[] =>
  Array.from({ length: count }, (_, i) => ({
    taskId: ex(i + 1),
    family: "f",
    publicInput: { id: i + 1 },
    hidden: hiddenAt(i + 1),
  }));
const keyed = (count: number) => makeTasks(count, (k) => ({ k }));
const idOf = (task: Task) => Number(asRecord(task.publicInput)?.id);
const holdsOwn = (task: Task) => asRecord(task.hidden)?.k === idOf(task);

const FAILS: VerifyResult = { kind: "fail", blocking: ["ok"] };
type Marks = { readonly objective?: number; readonly scores?: Record<string, number> };
const averaged = (scores: Record<string, number>): Marks => {
  const values = Object.values(scores);
  return { objective: values.reduce((sum, one) => sum + one, 0) / values.length, scores };
};
const graded =
  (
    bound: (task: Task, answer: JsonObject, files: Files) => boolean,
    marks: (task: Task, answer: JsonObject, files: Files) => Marks = () => ({}),
  ): Verifier =>
  async (task, given, _signal, files = []) => {
    const answer = asRecord(given) ?? {};
    return bound(task, answer, files) ? { kind: "pass", ...marks(task, answer, files) } : FAILS;
  };
const passAll: Verifier = async () => ({ kind: "pass" });
const verify: Verifier = async (task, answer) => {
  const fields = asRecord(answer);
  const blocking = [
    ...(isNumber(fields?.mass) && fields.mass > 10 ? ["mass"] : []),
    ...(task.family === "roof" && isNumber(fields?.span) && fields.span < 5 ? ["span"] : []),
  ];
  return blocking.length === 0 ? { kind: "pass" } : { kind: "fail", blocking };
};
const passing =
  (change: (answer: JsonObject | null) => VerifyResult): Verifier =>
  async (task, answer) => {
    const verdict = await verify(task, answer);
    return verdict.kind === "pass" ? change(asRecord(answer)) : verdict;
  };

const HOST = { found: () => true, width: 2 };
type Given = Partial<Read> & Pick<Read, "tasks" | "controls">;
const reading = (given: Given) =>
  readChecker({ brief: BRIEF, contract: HEAVY, verify, probes: false, ...HOST, ...given });
const probed = (
  given: Given & Pick<Read, "verify"> & { readonly objective?: Objective; readonly format?: JsonObject },
) => {
  const { objective, format, ...rest } = given;
  const contract = emptyContract(format, objective);
  return readChecker({ brief: briefOf([OK_CHECK], objective), contract, ...HOST, ...rest });
};
const readUnder = (answerFormat: JsonObject, checks: Verifier = passAll) =>
  reading({ contract: emptyContract(answerFormat), verify: checks, tasks: [ROOF, MAST], controls: [] });

const base64 = (text: string) => Buffer.from(text).toString("base64");
const textFile = (path: string, text: string): AnswerFile => ({ path, base64: base64(text), text });
const kindOf = (text: string) => /^\[(\S+)\] /u.exec(text)?.[1]?.replace(":", " ") ?? `unknown: ${text}`;
const kindsOf = ({
  faults,
  notes,
}: {
  readonly faults: readonly string[];
  readonly notes: readonly string[];
}) =>
  [...faults.map((one) => `fault ${kindOf(one)}`), ...notes.map((one) => `note ${kindOf(one)}`)].toSorted();
const tagged = (lines: readonly string[], tag: string) =>
  lines
    .map(kindOf)
    .filter((kind) => kind.startsWith(`${tag} `))
    .toSorted();

const UNIT = { quantity: "score", direction: "higher", scale: "unit" } as const;
const rubricOf = (...ids: string[]): Objective => ({ ...UNIT, items: ids.map((id) => ({ id, weight: 1 })) });

describe("the controls", () => {
  it("tally what each check passed, refused and caught, and refuse a control on no task", async () => {
    const { faults, checks } = await reading({ tasks: [ROOF, MAST], controls: SOUND });
    expect(faults).toEqual([]);
    expect(checks).toEqual([
      { id: "mass", instrument: "fe", missing: [], passed: 3, refused: 1, named: 1, caught: 1 },
      { id: "span", instrument: "author", missing: [], passed: 2, refused: 1, named: 1, caught: 1 },
    ]);
    const ghost = [{ ...onRoof({ mass: 5 }), taskId: "ghost-1" }];
    await expect(reading({ tasks: [ROOF], controls: ghost })).rejects.toThrow(
      "ghost-1, which the pack holds no task for",
    );
  });

  it("fault a wrong or changing verdict, and a check no control names or that refuses nothing", async () => {
    let calls = 0;
    const bad = await reading({
      verify: async (task, answer) =>
        asRecord(answer)?.flaky === true && calls++ === 0
          ? { kind: "fail", blocking: ["mass"] }
          : verify(task, answer),
      tasks: [ROOF],
      width: 1,
      controls: [onRoof({ mass: 50 }), onRoof({ mass: 5 }, "span"), onRoof({ mass: 5, flaky: true })],
    });
    expect(bad.faults).toEqual([
      matching(/Accept.*roof-1.*failed \(fail mass\)/u),
      matching(/Reject.*roof-1.*not refused by span \(pass\)/u),
      matching(/roof-1.*fail mass then pass/u),
      matching(/mass.*no reject control/u),
      matching(/span.*refused nothing/u),
    ]);
    const unnamed = [onRoof({ mass: 5 }), onRoof({ mass: 50, span: 1 }, "span")];
    expect((await reading({ tasks: [ROOF], controls: unnamed })).faults).toEqual([
      matching(/mass.*no reject control/u),
    ]);
  });

  it("say of a check that could not run only that, and note a delivered file without content", async () => {
    const { faults } = await reading({
      tasks: [ROOF],
      width: 1,
      found: (tool) => tool !== "fe",
      verify: async (_task, answer) =>
        asRecord(answer)?.mass === 5
          ? { kind: "faulty", check: "mass", reason: "segfault" }
          : { kind: "fail", blocking: ["span"] },
      controls: [onRoof({ mass: 5 }), onRoof({ mass: 50 }, "span")],
    });
    const said = faults.join("\n");
    for (const expected of [/mass names fe/u, /mass could not run.*segfault/u, /span has let nothing pass/u])
      expect(said).toMatch(expected);
    expect(said).not.toMatch(/mass has (?:refused nothing|let nothing pass)/u);

    const files = [textFile("report.md", ""), textFile("notes.md", "ok")];
    const empty = await reading({
      tasks: [ROOF],
      width: 1,
      controls: [onRoof({ mass: 5 }, null, files), onRoof({ mass: 50 }, "span", [textFile("reject.md", "")])],
    });
    expect(empty.notes).toEqual([matching(/\[deliverable:roof-1:report\.md\].*empty extract/u)]);
  });
});

describe("an instrument", () => {
  const AT = "2026-10-12T00:00:00.000Z";
  const both = { tasks: [ROOF, MAST], controls: SOUND };
  const admittedIn = (rows: Awaited<ReturnType<typeof reading>>["checks"], admitted: string[]) =>
    logged(AT, "checker.read", { rows: rows.map(({ id, instrument }) => ({ id, instrument })), admitted });

  it("has a name the host knows", () => {
    for (const known of ["author", "judge", "draft:tool", "draft:alpha, host:beta", "pack, draft:evil"])
      expect([known, isKnownInstrument(known)]).toEqual([known, true]);
    for (const unknown of ["pack, custom:evil", "pack, judge", "..", "draft:.."])
      expect([unknown, isKnownInstrument(unknown)]).toEqual([unknown, false]);
    expect(isAuthoredInstrument("pack, draft:evil")).toBe(true);
    const row = {
      id: "c1",
      instrument: "custom:foo",
      missing: [],
      passed: 1,
      refused: 1,
      named: 1,
      caught: 1,
    };
    expect(authoredFaults([row], new Set())[0]).toContain("names unrecognised instrument custom:foo");
  });

  it("is a check's engines, named by where they come from, and its author where it has none", async () => {
    const named = async (truthChecks: Brief["truthChecks"], found: Read["found"] = () => true) =>
      (await reading({ ...both, brief: briefOf(truthChecks), found })).checks;
    const engined = await named([
      truth("mass", "r1", { evidence: FE }),
      truth("span", "r2", { families: ["roof"], requiredToolIds: ["ccx", "gmsh"] }),
    ]);
    expect(engined.map(({ id, instrument }) => [id, instrument])).toEqual([
      ["mass", "fe"],
      ["span", "ccx, gmsh"],
    ]);
    expect(authoredFaults(engined, new Set())).toEqual([]);
    const [mixed] = await named([truth("ok", "r1", { requiredToolIds: ["alpha", "beta"] })], (id) =>
      id === "alpha" ? "draft" : id === "beta" ? "host" : false,
    );
    expect(mixed?.instrument).toBe("draft:alpha, host:beta");
  });

  it("written by the Examiner waits for the operator's word on each check", async () => {
    const { checks } = await reading({ ...both, brief: briefOf([truth("mass", "r1"), SPAN]) });
    expect(checks.map(({ instrument }) => instrument)).toEqual([AUTHOR, AUTHOR]);
    expect(authoredFaults(checks, new Set(["span"]))).toEqual([matching(/mass.*--admit mass/u)]);
    expect(authoredFaults(checks, new Set(["mass", "span"]))).toEqual([]);
    const [first, second] = [admittedIn(checks, ["span"]), admittedIn(checks, ["mass", "span"])];
    expect(unadmitted([first])).toEqual(["mass"]);
    expect(unadmitted([first, second])).toEqual([]);
    expect(unadmitted([first], [])).toEqual(["mass", "span"]);
    expect(unadmitted([first], [], "judge")).toEqual([]);
    const judge = logged(AT, "checker.read", { rows: [{ id: "j", instrument: JUDGE }] });
    expect(unadmitted([judge], [], "judge")).toEqual(["j"]);
  });

  it("departs from the frozen exam when the contract, the checks or the tools are others", () => {
    const own = { contract: "c-1", checks: "p-1" };
    const equipped = { ...own, tools: "t-1" };
    const [CHECKS, BOTH, TOOLS] = [
      /another check program/u,
      /another contract and check program/u,
      /another verifier tools/u,
    ];
    for (const [frozen, now, says] of [
      [null, own, null],
      [own, own, null],
      [equipped, own, null],
      [own, equipped, null],
      [{ ...own, tools: "t-0" }, equipped, TOOLS],
      [{ ...own, checks: "p-0" }, own, CHECKS],
      [{ contract: "c-0", checks: "p-0" }, own, BOTH],
    ] as const) {
      const said = departure(frozen === null ? [] : [logged(AT, "contract.frozen", frozen)], now);
      if (says === null) expect(said).toBeNull();
      else expect(said).toMatch(says);
    }
    const digests = [own, equipped, { ...own, tools: "t-2" }].map(checkerDigest);
    expect(new Set(digests).size).toBe(digests.length);
  });

  const MEASURED = { quantity: "mass in kg", direction: "lower" } as const;
  const weighed = passing((answer) =>
    isNumber(answer?.mass) ? { kind: "pass", objective: answer.mass } : { kind: "pass" },
  );
  const NONE = { missing: [], passed: 0, refused: 0, named: 0, caught: 0 };

  it("of the objective needs the same word, and a Judge's item its own", async () => {
    const brief = briefOf(BRIEF.truthChecks, MEASURED);
    const { checks, faults } = await reading({ ...both, brief, verify: weighed });
    expect(faults).toEqual([]);
    expect(checks.at(-1)).toEqual({ ...NONE, id: "objective", instrument: AUTHOR, passed: 2 });
    expect(authoredFaults(checks, new Set(["span"]))).toEqual([matching(/objective.*--admit objective/u)]);
    const items = [
      { id: "acc", weight: 1 },
      { id: "style", weight: 1, kind: "judge", criterion: "The answer reads plainly." },
    ] as const;
    const mixed = await reading({
      ...both,
      brief: briefOf(BRIEF.truthChecks, { ...UNIT, items: [...items] }),
    });
    expect(mixed.checks.filter(({ id }) => id === "acc" || id === "style")).toEqual([
      { ...NONE, id: "style", instrument: JUDGE },
    ]);
    expect(authoredFaults(mixed.checks, new Set(["span", "objective"]))).toEqual([
      matching(/style.*--admit-judge/u),
    ]);
  });

  it.each<[string, ToolAvailability, string, fault: RegExp | null, admit: RegExp | null]>([
    ["python3", "host", `${HOST_TOOL}python3`, null, /objective runs host tool python3.*--admit objective/u],
    ["python3", false, AUTHOR, /objective names python3.*tool path/u, null],
    ["ngspice", "pack", "ngspice", null, null],
    ["ngspice", "draft", "draft:ngspice", null, /objective runs Examiner-staged ngspice.*--admit objective/u],
  ])("of an objective that runs %s from %s is %s", async (tool, availability, instrument, fault, admit) => {
    const { checks, faults } = await reading({
      ...both,
      brief: { ...briefOf(BRIEF.truthChecks, MEASURED), objectiveTools: [tool] },
      verify: weighed,
      found: (id) => (id === tool ? availability : "pack"),
    });
    expect(checks.at(-1)).toMatchObject({ id: "objective", instrument });
    expect(faults).toEqual(fault === null ? [] : [matching(fault)]);
    if (fault !== null) return;
    const waiting = authoredFaults(checks, new Set(["mass", "span"]));
    expect(waiting).toEqual(admit === null ? [] : [matching(admit)]);
    expect(authoredFaults(checks, new Set(["mass", "span", "objective"]))).toEqual([]);
    if (availability === "draft")
      expect(unadmitted([admittedIn(checks, ["mass", "span"])])).toEqual(["objective"]);
  });

  it("of the objective is at fault when its value drifts, is missing or cannot be measured", async () => {
    const brief = briefOf(BRIEF.truthChecks, MEASURED);
    let n = 0;
    const drifting = await reading({
      brief,
      verify: passing(() => ({ kind: "pass", objective: ++n })),
      tasks: [ROOF],
      controls: SOUND.slice(0, 1),
      width: 1,
    });
    expect(drifting.faults[0]).toMatch(/roof-1.*pass 1.*pass 2/u);
    expect((await reading({ ...both, brief })).faults).toEqual([matching(/objective.*measured nothing/u)]);
    const broken = passing(() => ({ kind: "faulty", check: "objective", reason: "NaN" }));
    expect((await reading({ ...both, brief, verify: broken })).faults).toEqual([
      matching(/roof-1.*faulty objective.*NaN/u),
      matching(/mast-1.*faulty objective.*NaN/u),
      matching(/objective.*not be measured.*NaN/u),
    ]);
  });
});

describe("the do-nothing answer", () => {
  const massField = (field: JsonObject) => needs({ mass: field });
  const idleFaults = (faults: readonly string[]) =>
    faults.filter((one) => one.startsWith("Minimal schema-valid"));

  it("must fail every task, and is noted where no valid one could be formed", async () => {
    const lax: Verifier = async (task, answer) =>
      task.family === "roof" && asRecord(answer)?.span === undefined
        ? { kind: "faulty", check: "span", reason: "no span to read" }
        : verify(task, answer);
    expect(idleFaults((await readUnder({ type: "object" }, lax)).faults)).toEqual([
      matching(/roof-1.*faulty span.*no span to read/u),
      matching(/mast-1.*pass/u),
    ]);
    const strict: Verifier = async () => ({ kind: "fail", blocking: ["mass"] });
    expect(idleFaults((await readUnder({ type: "object" }, strict)).faults)).toEqual([]);

    const unformed = await readUnder(massField({ type: "string", pattern: "^[0-9]+$" }));
    expect([unformed.rejected, idleFaults(unformed.faults)]).toEqual([[], []]);
    expect(unformed.notes).toEqual([matching(/\{"mass":""\}/u)]);
    expect(unformed.unformed).toContain("pattern");
  });

  it("is the least value each schema allows, through references and their loops", async () => {
    const least: readonly [JsonObject, JsonValue][] = [
      [{ const: "fixed" }, "fixed"],
      [{ enum: ["a", "b"] }, "a"],
      [{ anyOf: [{ type: "boolean" }, { type: "string" }] }, false],
      [{ oneOf: [{ type: "integer", exclusiveMinimum: 4 }] }, 5],
      [{ type: ["string", "null"], minLength: 3 }, "xxx"],
      [{ type: "array", minItems: 2, items: { type: "number", minimum: 7 } }, [7, 7]],
      [{ type: "unknown" }, null],
      [{ type: "array", minItems: 1 }, [null]],
      [{ $ref: "#/" }, null],
    ];
    for (const [field, mass] of least) expect((await readUnder(massField(field))).idle).toEqual({ mass });

    const cites = { type: "array", items: { type: "string" } };
    for (const $ref of ["#/$defs/ci~1tes~0", "#/$defs/choices/anyOf/0"]) {
      const referred = await readUnder({
        ...massField(needs({ cites: { $ref }, more: { $ref } })),
        $defs: { "ci/tes~": cites, choices: { anyOf: [cites] } },
      });
      expect([referred.idle, referred.unformed]).toEqual([{ mass: { cites: [], more: [] } }, null]);
    }
    const $ref = "#/$defs/node";
    const looped = await readUnder({ $defs: { node: { $ref } }, ...massField({ $ref }) });
    expect(looped.idle).toEqual({ mass: null });
    expect(looped.unformed).not.toBeNull();
    const named = { $defs: { node: { $id: "node", $ref: "node" } }, ...massField({ $ref: "node" }) };
    expect((await readUnder(named)).unformed).not.toBeNull();
  });
});

describe("what the probes find each input does (probeReading)", () => {
  const DIMS = {
    task: ["bound", "partial", "unbound"],
    hidden: ["valid", "objective", "unread", "same", "none", "non-result"],
    files: ["none", "empty", "unread", "presence", "header", "rows", "one line"],
    judge: ["code", "mixed", "judged"],
  } as const;
  type World = { [K in keyof typeof DIMS]: (typeof DIMS)[K][number] };
  const PLAIN = { id: "plain", weight: 1, kind: "judge", criterion: "The note explains the flags." } as const;
  const OBJECTIVES: Readonly<Record<World["judge"], Objective>> = {
    code: { quantity: "score", direction: "higher" },
    mixed: { ...UNIT, items: [{ id: "acc", weight: 1 }, PLAIN] },
    judged: { ...UNIT, items: [PLAIN] },
  };
  const checker =
    (world: World): Verifier =>
    async (task, answer, _signal, files) => {
      const id = idOf(task);
      const v = asRecord(answer)?.v;
      const own = holdsOwn(task);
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
      if (!bound || !delivered || (world.hidden === "valid" && !own)) return FAILS;
      if (world.hidden === "non-result" && !own) return { kind: "non-result", reason: "wall timeout" };
      if (world.judge === "judged") return { kind: "pass" };
      const objective = 0.6 + id / 10 + (world.hidden === "objective" && own ? 0.1 : 0);
      return { kind: "pass", objective, ...(world.judge === "mixed" ? { scores: { acc: objective } } : {}) };
    };
  const readWorld = (world: World) => {
    const table = [textFile("table.csv", world.files === "one line" ? "x" : "x\n1\n")];
    const files = world.files === "none" ? undefined : world.files === "empty" ? [] : table;
    return readChecker({
      ...HOST,
      brief: briefOf([OK_CHECK], OBJECTIVES[world.judge]),
      contract: emptyContract(needs({ v: "string" })),
      verify: checker(world),
      tasks: makeTasks(3, (id) => (world.hidden === "none" ? null : { k: world.hidden === "same" ? 1 : id })),
      controls: [...IDS.map((id) => accept(id, { v: ex(id) }, files)), refuse(1, { v: "" }, files)],
    });
  };
  const expected = ({ task, hidden, files, judge }: World): string[] => {
    const blind = hidden === "unread" || (hidden === "objective" && judge === "judged");
    const passes = task !== "bound" || files === "unread" || hidden === "unread" || hidden === "objective";
    return [
      ...(task === "unbound"
        ? IDS.map((id) => `${judge === "judged" ? "note" : "fault"} unbound ${ex(id)}`)
        : []),
      ...(blind ? [`${judge === "code" ? "fault" : "note"} hidden`] : []),
      ...(files === "unread" ? ["fault files"] : []),
      ...(judge === "mixed" && !passes ? ["note unprobed acc"] : []),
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

describe("the measure", () => {
  const V = needs({ v: "number" });
  const N = needs({ n: "number" });
  const byV = (task: Task, { v }: JsonObject) => v === idOf(task);
  const BY_V = [...IDS.map((id) => accept(id, { v: id })), refuse(1, { v: 0 })];

  it.each<[span: [number, number], hidden: boolean, kinds: string[]]>([
    [[0.2, 0.9], true, ["note flat still"]],
    [[0.32, 0.5], true, ["note ceiling accuracy", "note flat still"]],
    [[0.01, 0.99], true, ["note binary accuracy", "note flat still"]],
    [[0, 0.01], true, ["fault hidden", "note binary accuracy", "note ceiling accuracy", "note flat still"]],
    [[0.2, 0.9], false, ["note ceiling accuracy", "note unprobed accuracy", "note unprobed still"]],
  ])("that moves over %j, with hidden values %p, is told %j", async ([low, high], hidden, kinds) => {
    const read = await probed({
      objective: {
        ...UNIT,
        items: [
          { id: "accuracy", weight: 3 },
          { id: "still", weight: 1 },
        ],
      },
      format: V,
      tasks: hidden ? keyed(3) : makeTasks(3),
      controls: BY_V,
      verify: graded(byV, (task) => {
        const [accuracy, still] = holdsOwn(task) ? [high, 1] : [low, 0.995];
        return { objective: (3 * accuracy + still) / 4, scores: { accuracy, still } };
      }),
    });
    expect(kindsOf(read)).toEqual(kinds);
  });

  it("must hold a specialist's work above the baseline by more than a tie, in any order", async () => {
    const OUT = "deliverables/out.xlsx";
    const answer = { files: [OUT] };
    const file = (payload: string) => [{ path: OUT, base64: payload }];
    const accuracyOf: Readonly<Record<string, number>> = {
      specialist: 0.92,
      exact: 0.92 - 0.04 / 3,
      near: 0.915,
      above: 0.96,
      baseline: 0.45,
    };
    const separated = (
      payload: string,
      first = false,
      objective: Objective | null = rubricOf("accuracy", "own"),
    ) => {
      const broken = textFile("deliverables/bad.ipynb", "{bad");
      const base = [
        baseline(1, answer, [...file(payload), broken]),
        ...(payload.endsWith(":baseline") ? [baseline(2, answer, file("ex-002:baseline"))] : []),
      ];
      const specialists = IDS.map((id) => accept(id, answer, file(`${ex(id)}:specialist`)));
      const payloadIn = (files: Files) => files.find(({ path }) => path === OUT)?.base64 ?? "";
      return probed({
        ...keyIfDefined("objective", objective ?? undefined),
        format: needs({ files: { type: "array", items: { type: "string" } } }),
        tasks: makeTasks(3),
        controls: [
          ...(first ? [...base, ...specialists] : [...specialists, ...base]),
          refuse(1, answer, file("invalid")),
        ],
        verify: graded(
          (task, _answer, files) => payloadIn(files).startsWith(`${task.taskId}:`),
          (task, _answer, files) => {
            if (objective === null) return {};
            const accuracy = accuracyOf[payloadIn(files).split(":")[1] ?? ""] ?? 0;
            const own = 0.6 + 0.1 * idOf(task);
            return { objective: (3 * accuracy + own) / 4, scores: { accuracy, own } };
          },
        ),
      });
    };
    const apart = await separated("ex-001:baseline");
    expect([apart.faults, apart.notes]).toEqual([[], [matching(/^\[flat:own\]/u)]]);
    const reordered = await separated("ex-001:baseline", true);
    expect([reordered.faults, reordered.notes]).toEqual([[], apart.notes]);
    expect((await separated("ex-001:exact")).faults).toEqual([]);
    expect((await separated("ex-001:baseline", false, null)).faults).toEqual([]);
    for (const tied of ["ex-001:near", "ex-001:above"])
      expect((await separated(tied)).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
    expect((await separated("invalid")).faults).toEqual([matching(/^Baseline control for ex-001 failed/u)]);

    const heavier = (mass: number) =>
      probed({
        objective: { quantity: "mass in kg", direction: "lower" },
        format: needs({ mass: "number" }),
        tasks: makeTasks(2),
        controls: [
          accept(1, { task: ex(1), mass: 10 }),
          accept(2, { task: ex(2), mass: 10 }),
          baseline(1, { task: ex(1), mass }),
          refuse(1, { task: ex(1), mass: 0 }),
        ],
        verify: graded(
          (task, given) => Number(given.mass) > 0 && given.task === task.taskId,
          (_task, given) => ({ objective: Number(given.mass) }),
        ),
      });
    expect((await heavier(10.102)).faults).toEqual([]);
    for (const mass of [10.1, 9.5])
      expect((await heavier(mass)).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);

    const twoSpecialists = (...scores: readonly number[]) =>
      probed({
        objective: UNIT,
        format: needs({ id: "number", score: "number" }),
        tasks: makeTasks(2),
        controls: [
          ...scores.map((score) => accept(1, { id: 1, score })),
          accept(2, { id: 2, score: 0.9 }),
          baseline(1, { id: 1, score: 0.34 }),
          refuse(1, { id: 0, score: 0 }),
        ],
        verify: graded(
          (task, { id }) => id === idOf(task),
          (_task, { score }) => ({ objective: Number(score) }),
        ),
      });
    for (const scores of [
      [0.32, 0.35],
      [0.35, 0.32],
    ])
      expect((await twoSpecialists(...scores)).faults).toEqual([matching(/^\[baseline:ex-001\]/u)]);
  });

  type Row = Readonly<Record<string, number>>;
  type Pair = { readonly spec: Row; readonly base: Row };
  const paired = (
    ids: readonly number[],
    marks: (task: Task, role: "spec" | "base") => Record<string, number>,
  ) =>
    probed({
      objective: rubricOf(...Object.keys(marks(keyed(1)[0] ?? ROOF, "spec"))),
      format: needs({ id: "number", role: "string" }),
      tasks: keyed(3).filter((task) => ids.includes(idOf(task))),
      controls: [
        ...ids.map((id) => accept(id, { id, role: "spec" })),
        ...ids.map((id) => baseline(id, { id, role: "base" })),
        refuse(1, { id: 0, role: "spec" }),
      ],
      verify: graded(
        (task, { id }) => id === idOf(task),
        (task, { role }) => averaged(marks(task, role === "base" ? "base" : "spec")),
      ),
    });
  const pair = (spec: readonly number[], base: readonly number[]): Pair => {
    const row = ([ph = 0, cost = 0, stuck = 0]: readonly number[]) => ({ ph, cost, stuck });
    return { spec: row(spec), base: row(base) };
  };
  const rows = (pairs: readonly Pair[], ids: readonly number[] = IDS) =>
    paired(ids, (task, role) => {
      const { ph = 0, cost = 0, stuck = 0 } = pairs[idOf(task) - 1]?.[role] ?? {};
      return { ph: holdsOwn(task) ? ph : Math.max(0, ph - 0.2), cost, stuck };
    });

  it("names the rubric items on which the baseline never loses", async () => {
    const [single, staggered] = [
      [pair([0.8, 0.95, 0.7], [0.81, 0.3, 0.69])],
      [
        pair([0.85, 0.95, 0.6], [0.9, 0.4, 0.6]),
        pair([0.92, 0.8, 0.7], [0.7, 0.8, 0.7]),
        pair([0.9, 0.85, 0.8], [0.9, 0.6, 0.8]),
      ],
    ];
    expect(kindsOf(await rows(single, [1]))).toEqual(["note baseline-item ph", "note ceiling stuck"]);
    const read = await rows(staggered);
    expect(kindsOf(read)).toEqual(["note flat stuck"]);
    expect((await rows(staggered, [3, 1, 2])).notes).toEqual(read.notes);
    const tradeoff = await rows([
      pair([0.8, 0.95, 0.9], [0.85, 0.3, 0.6]),
      pair([0.80999, 0.95, 0.9], [0.8, 0.3, 0.6]),
      pair([0.8, 0.95, 0.9], [0.82, 0.3, 0.6]),
    ]);
    expect(kindsOf(tradeoff)).toEqual(["note baseline-item ph"]);
    expect(tradeoff.notes[0]).toContain("max drop 0.00999");
    const near = await rows([
      pair([0.9, 0.95, 0.50999], [0.5, 0.3, 0.5]),
      pair([0.9, 0.95, 0.6], [0.5, 0.3, 0.6]),
      pair([0.9, 0.95, 0.7], [0.5, 0.3, 0.7]),
    ]);
    expect(kindsOf(near)).toEqual(["note ceiling stuck", "note flat stuck"]);
    expect(near.notes.join("\n")).toContain("max 0.00999");
  });

  it("names an item that only the hidden values move as flat between specialist and baseline", async () => {
    const read = await paired(IDS, (task, role) => {
      const own = holdsOwn(task);
      return { cliff: own ? 1 : 0, steady: own ? 0.85 : 0.35, moving: role === "base" ? 0.4 : 0.9 };
    });
    expect(kindsOf(read)).toEqual(["note binary cliff", "note flat cliff", "note flat steady"]);
    const steady = read.notes.find((note) => note.startsWith("[flat:steady]"));
    expect(steady).toContain("3 paired controls");
    expect(steady).not.toContain("probes.");
  });

  it.each<[string, hidden: readonly JsonValue[], blocks: boolean]>([
    ["other keys", IDS.map((id) => ({ [`k${String(id)}`]: id })), false],
    ["the same keys", IDS.map((id) => ({ k: id })), true],
    ["other types", [1, "s", { k: 3 }], false],
  ])("may only fail on another task's hidden values where they have %s", async (_what, hidden, blocks) => {
    const { faults, notes } = await probed({
      format: V,
      tasks: makeTasks(3, (id) => hidden[id - 1] ?? null),
      controls: BY_V,
      verify: async (task, answer) => {
        if (!byV(task, asRecord(answer) ?? {})) return FAILS;
        return sameJsonValue(task.hidden, hidden[idOf(task) - 1] ?? null)
          ? { kind: "pass" }
          : { kind: "faulty", check: "ok", reason: "missing hidden.calibration" };
      },
    });
    const said = [
      matching(/^\[probe-faulty:hidden-swap:ok\] .*hidden-swap probe \(missing hidden\.calibration\)/u),
    ];
    expect([faults, notes]).toEqual(blocks ? [said, []] : [[], said]);
  });

  const probeKinds = (read: Parameters<typeof kindsOf>[0]) =>
    kindsOf(read).filter((kind) => !/^(?:fault|note) unknown/u.test(kind));

  it("that ignores hidden values, tasks or gradations is named as such", async () => {
    for (const [world, acc, controls, kinds] of [
      ["constant", () => 1, 1, ["fault hidden", "note flat acc"]],
      ["all or nothing", (own: boolean) => (own ? 1 : 0), 2, ["note binary acc"]],
      ["scored on the control alone", (own: boolean) => (own ? 1 : undefined), 1, ["fault hidden"]],
    ] as const) {
      const read = await probed({
        objective: rubricOf("acc"),
        format: V,
        tasks: keyed(2),
        controls: BY_V.slice(0, controls),
        verify: graded(byV, (task) => {
          const score = acc(holdsOwn(task));
          return score === undefined ? { objective: 1 } : averaged({ acc: score });
        }),
      });
      expect([world, probeKinds(read)]).toEqual([world, [...kinds]]);
    }
    const blind = await probed({
      objective: UNIT,
      format: N,
      tasks: keyed(2),
      controls: [accept(1, { n: 4 })],
      verify: async () => ({ kind: "pass", objective: 0.5 }),
    });
    expect(probeKinds(blind)).toEqual(["fault hidden", "fault unbound ex-001"]);
  });

  it("is probed quietly at the floor, on one task and without an accepted control, and faults once", async () => {
    const edge = (tasks: readonly Task[], check: Verifier, answer?: JsonObject) =>
      probed({
        objective: rubricOf("acc"),
        format: N,
        tasks,
        controls: [accept(1, answer ?? { n: 4 })],
        verify: check,
      });
    const always = (score: (task: Task) => number) =>
      graded(
        () => true,
        (task) => averaged({ acc: score(task) }),
      );
    const floor = always((task) => (asRecord(task.hidden)?.k === 1 ? 0 : TIE_TOLERANCE));
    expect((await edge(keyed(2), floor)).faults.join("\n")).not.toContain("Swapping hidden values");
    const unprobed = "code rubric item acc";
    const single = await edge(
      keyed(1),
      always(() => 0.5),
    );
    expect(single.faults.join("\n")).not.toContain("passed every other example task");
    expect(single.notes.join("\n")).toContain(unprobed);
    const refused = await edge(keyed(2), async () => FAILS);
    expect(refused.notes.join("\n")).not.toContain(unprobed);
    const faulty = await edge(
      makeTasks(3),
      async (task, answer) =>
        asRecord(answer)?.own === task.taskId
          ? { kind: "pass", ...averaged({ acc: 0.5 }) }
          : { kind: "faulty", check: "ok", reason: "boom" },
      { own: "ex-001", n: 4 },
    );
    expect(faulty.faults.filter((one) => one.includes("Check ok faulted during task-swap"))).toHaveLength(1);
  });

  it("on the unit scale must leave the baseline between its ends", async () => {
    const partial = "fault baseline-interior ex-001";
    const ends: readonly [Objective, number, number, string[]][] = [
      [rubricOf("acc"), 1, 0.05, [partial]],
      [rubricOf("acc"), 1, 0.06, []],
      [rubricOf("acc"), 1, 0.94, []],
      [rubricOf("acc"), 1, 0.95, [partial]],
      [{ quantity: "score", direction: "higher" }, 1, 0.95, []],
      [{ ...UNIT, direction: "lower" }, 0, 0.95, []],
    ];
    for (const [objective, best, base, kinds] of ends) {
      const read = await probed({
        objective,
        format: N,
        tasks: makeTasks(1),
        controls: [accept(1, { n: best }), baseline(1, { n: base })],
        verify: graded(
          (_task, { n }) => n === best || n === base,
          (_task, { n }) => (n === best ? averaged({ acc: best }) : { objective: base }),
        ),
      });
      const found = kindsOf(read).filter((kind) => /baseline|flat/u.test(kind));
      expect([objective, base, found]).toEqual([objective, base, kinds]);
    }
  });

  it("may give credit for another task's answer only when it loses some, on the scale of each task", async () => {
    const forecast = (cap: (task: Task) => number, loss: (off: number) => number, withBaseline = false) => {
      const tasks = [1, 0].map((target, at): Task => {
        const id = at === 0 ? "east" : "west";
        return { taskId: id, family: "Forecast", publicInput: { id }, hidden: { target } };
      });
      const targetOf = (task: Task) => Number(asRecord(task.hidden)?.target);
      return probed({
        objective: UNIT,
        tasks,
        controls: tasks.flatMap(({ taskId }, at) => {
          const own = { ...accept(1, { forecast: 1 - at }), taskId };
          return [
            own,
            { ...own, answer: { forecast: 2 }, refusedBy: "ok" },
            ...(withBaseline ? [{ ...own, answer: { forecast: 0.5 }, baseline: true as const }] : []),
          ];
        }),
        verify: graded(
          (_task, given) => isNumber(given.forecast) && given.forecast >= 0 && given.forecast <= 1,
          (task, given) => ({ objective: cap(task) - loss(Number(given.forecast) - targetOf(task)) }),
        ),
      });
    };
    const squared = (off: number) => off ** 2;
    expect((await forecast(() => 1, squared, true)).faults).toEqual([]);
    const constant = await forecast(
      () => 1,
      () => 0,
    );
    expect(tagged(constant.faults, "unbound")).toHaveLength(2);
    const unequal = await forecast(
      ({ taskId }) => (taskId === "east" ? 0.6 : 0.9),
      (off) => 0.2 * Math.abs(off),
    );
    expect(tagged(unequal.faults, "unbound")).toEqual([]);
  });
});

function prng(seed: number) {
  let state = seed >>> 0;
  const int = (bound: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
  const pick = <T>(items: readonly T[]): T => {
    const item = items[int(items.length)];
    if (item === undefined) throw new Error("empty pick");
    return item;
  };
  const shuffle = <T>(items: readonly T[]): T[] =>
    items
      .map((item) => [int(2 ** 30), item] as const)
      .toSorted(([a], [b]) => a - b)
      .map(([, item]) => item);
  return { int, pick, shuffle };
}

describe("over seeded exams", () => {
  const rng = prng(20_261_123);

  it("conserves every check's tally, never faults more for one more admission, and ignores order", async () => {
    const families = ["alpha", "beta", "gamma"] as const;
    for (let trial = 0; trial < 30; trial += 1) {
      const engine = { kind: "external", requiredToolIds: ["eng"] } as const;
      const truthChecks = Array.from({ length: 1 + rng.int(4) }, (_, i) =>
        truth(`c${String(i)}`, "r1", {
          families: rng.int(2) === 0 ? "all" : [rng.pick(families)],
          evidence: rng.int(2) === 0 ? { kind: "authored" } : engine,
        }),
      );
      const brief = briefOf(truthChecks);
      const tasks = Array.from({ length: 2 + rng.int(3) }, (_, i): Task => {
        const taskId = `t-${String(i)}`;
        return { taskId, family: rng.pick(families), publicInput: { i }, hidden: null };
      });
      const controls = Array.from({ length: 2 + rng.int(6) }, (_, i): Control => {
        const refusedBy = rng.int(2) === 0 ? null : rng.pick(truthChecks).id;
        return { taskId: rng.pick(tasks).taskId, answer: { mass: i + 1 }, refusedBy };
      });
      const appliesTo = (taskId: string) => {
        const task = tasks.find((one) => one.taskId === taskId);
        return task === undefined ? [] : applicableTruthChecks(brief, task).map(({ id }) => id);
      };
      const key = (taskId: string, answer: JsonValue | undefined) => `${taskId}:${JSON.stringify(answer)}`;
      const refusals = new Map(
        controls.map(({ taskId, answer }) => [
          key(taskId, answer),
          appliesTo(taskId).filter(() => rng.int(3) === 0),
        ]),
      );
      const checks: Verifier = async ({ taskId }, answer) => {
        const blocking = refusals.get(key(taskId, answer)) ?? ["c0"];
        return blocking.length === 0 ? { kind: "pass" } : { kind: "fail", blocking };
      };
      const read = await reading({ brief, tasks, controls, verify: checks });
      for (const { id, passed, refused, caught, named } of read.checks) {
        const decided = read.runs.filter(
          ({ taskId, verdicts: [first] }) => decides(first) && appliesTo(taskId).includes(id),
        );
        expect(passed + refused).toBe(decided.length);
        expect(caught).toBeLessThanOrEqual(Math.min(named, refused));
      }
      const faultsWith = (admitted: readonly string[]) => authoredFaults(read.checks, new Set(admitted));
      const idsOf = (authored: boolean) =>
        read.checks.filter(({ instrument }) => (instrument === AUTHOR) === authored).map(({ id }) => id);
      expect(faultsWith(idsOf(true))).toEqual([]);
      expect(faultsWith(idsOf(false))).toEqual(faultsWith([]));
      const ids = read.checks.map(({ id }) => id);
      const counts = [0, ...ids.keys().map((at) => at + 1)].map((n) => faultsWith(ids.slice(0, n)).length);
      expect(counts).toEqual(counts.toSorted((a, b) => b - a));
      const moved = await reading({
        brief,
        tasks: rng.shuffle(tasks),
        controls: rng.shuffle(controls),
        verify: checks,
      });
      expect(moved.checks).toEqual(read.checks);
      expect(moved.faults.toSorted()).toEqual(read.faults.toSorted());
      expect(moved.notes.toSorted()).toEqual(read.notes.toSorted());
    }
  });

  it("forms a do-nothing answer or says why not for every schema, and counts the tasks that refuse it", async () => {
    const schemaOf = (depth: number): JsonObject => {
      if (depth <= 0)
        return rng.pick<JsonObject>([
          { type: "string", minLength: rng.int(4) },
          { type: "integer", minimum: rng.int(5) },
          { type: "number", exclusiveMinimum: rng.int(3) },
          { type: "boolean" },
          { const: "k" },
          { enum: [1, 2] },
          { $ref: "#/$defs/self" },
        ]);
      const inner = schemaOf(depth - 1);
      return rng.pick<JsonObject>([
        needs({ a: inner }),
        { type: "array", minItems: rng.int(3), items: inner },
        { anyOf: [inner, { type: "string" }] },
      ]);
    };
    for (let i = 0; i < 30; i += 1) {
      const self = rng.int(2) === 0 ? { $ref: "#/$defs/self" } : { type: "string" };
      const read = await readUnder(
        { ...needs({ root: schemaOf(2) }), $defs: { self } },
        async ({ taskId }) => (taskId === "roof-1" ? { kind: "fail", blocking: ["mass"] } : { kind: "pass" }),
      );
      expect(read.rejected).toHaveLength(read.unformed === null ? 2 : 0);
      if (read.unformed === null) expect(read.idleRejections).toBe(1);
    }
  });
});

describe("the files an answer delivers", () => {
  const JSON_TEXT = '{"ok":true}';
  const CSV_TEXT = "k,v\n1,2\n";
  const file = textFile("recipe.json", JSON_TEXT);
  const delivered = [file, textFile("summary.csv", CSV_TEXT)];
  const nameOf = ({ path }: AnswerFile) => path.split("/").at(-1) ?? "";
  const named = (files: Files, name: string) => files.filter((one) => nameOf(one) === name);
  const at = (files: Files, path: string) => files.find((one) => one.path === path)?.text;
  const parses = (files: Files) =>
    files
      .filter(({ path }) => path.endsWith(".json"))
      .every(({ text = "" }) => {
        try {
          return JSON.parse(text) !== undefined;
        } catch {
          return false;
        }
      });
  const both = ["duplicate-file ex-001", "duplicate-file ex-002"];
  const looked = async (verifier: Verifier, objective: Objective) => {
    const read = await probed({
      brief: briefOf([OK_CHECK], objective),
      contract: emptyContract(),
      tasks: keyed(2),
      controls: [accept(1, { id: 1 }, delivered), accept(2, { id: 2 }, delivered), refuse(1, { id: 0 }, [])],
      verify: verifier,
    });
    return tagged(read.faults, "duplicate-file");
  };

  it.each<[string, (files: Files) => boolean, sound: boolean]>([
    ["the first file", (files) => files[0]?.text === JSON_TEXT, false],
    ["the last file", (files) => files.at(-1)?.text === CSV_TEXT, false],
    [
      "a path's ending",
      (files) => files.find(({ path }) => path.endsWith("summary.csv"))?.text === CSV_TEXT,
      false,
    ],
    [
      "a map by name",
      (files) => new Map(files.map((one) => [nameOf(one), one])).get("recipe.json")?.text === JSON_TEXT,
      false,
    ],
    [
      "the last by path",
      (files) =>
        named(files, "summary.csv")
          .toSorted((a, b) => (a.path < b.path ? -1 : 1))
          .at(-1)?.text === CSV_TEXT,
      false,
    ],
    [
      "a name that is also last",
      (files) =>
        named(files, "summary.csv")[0]?.text === CSV_TEXT &&
        files.slice(-1).some((one) => nameOf(one) === "summary.csv"),
      false,
    ],
    [
      "a name beside valid JSON",
      (files) => parses(files) && named(files, "summary.csv")[0]?.text === CSV_TEXT,
      false,
    ],
    ["its path", (files) => at(files, "recipe.json") === JSON_TEXT, true],
    [
      "its path among few files",
      (files) => files.length <= 4 && at(files, "recipe.json") === JSON_TEXT,
      true,
    ],
    [
      "its path among two files",
      (files) => files.length === 2 && at(files, "recipe.json") === JSON_TEXT,
      true,
    ],
    ["its path beside valid JSON", (files) => parses(files) && at(files, "recipe.json") === JSON_TEXT, true],
  ])(
    "may be found by %s only where a second file of that name changes nothing",
    async (_what, finds, sound) => {
      const verifier = graded(
        (task, { id }, files) => id === idOf(task) && finds(files),
        () => ({ objective: 0.9 }),
      );
      expect(await looked(verifier, { quantity: "score", direction: "higher" })).toEqual(sound ? [] : both);
    },
  );

  it("may lose no more than a tie to a second file of the same name", async () => {
    for (const [duplicate, extra, expected] of [
      [0.79, 0.80999, both],
      [0.81, 0.79, []],
      [0.79001, 0.8, []],
    ] as const) {
      const verifier = graded(
        (task, { id }, files) => id === idOf(task) && files.some(({ path }) => path === file.path),
        (_task, _answer, files) => {
          const first = files.find(({ path }) => path.endsWith(file.path));
          if (first !== undefined && first.path < file.path) return { objective: duplicate };
          return { objective: files.some(({ path }) => path.includes("/")) ? extra : 0.8 };
        },
      );
      expect(await looked(verifier, UNIT)).toEqual([...expected]);
    }
  });

  const listed = ({ files }: JsonObject, given: Files) =>
    sameJsonValue(files, given.map(({ path }) => path).toSorted());

  it("are each noted when no check misses them, in a workspace alone", async () => {
    const controls = IDS.map((id) => {
      const paths = ["a.csv", "b.csv", "c.csv"].slice(0, 4 - id);
      return accept(
        id,
        { files: paths },
        paths.toReversed().map((path) => textFile(path, "ok\n")),
      );
    });
    const refused = refuse(1, { files: [] }, []);
    const unchecked = async (count: number, verifier: Verifier, contract = emptyContract()) => {
      const read = await probed({
        contract,
        tasks: makeTasks(count),
        controls: [...controls.slice(0, count), refused],
        verify: verifier,
      });
      return tagged(read.notes, "unchecked-file").map((kind) => kind.split(" ")[1]);
    };
    const any = graded((_task, answer, files) => files.length > 0 && listed(answer, files));
    expect(await unchecked(3, any)).toEqual([
      "ex-001:a.csv",
      "ex-001:b.csv",
      "ex-001:c.csv",
      "ex-002:a.csv",
      "ex-002:b.csv",
    ]);
    expect(await unchecked(3, any, emptyContract({ type: "object" }))).toEqual([]);
    const two = graded((_task, _answer, files) =>
      ["a.csv", "b.csv"].every((path) => files.some((one) => one.path === path)),
    );
    expect(await unchecked(2, two)).toEqual(["ex-001:c.csv"]);
  });

  it("are probed one by one on a proposed task: a required one missed is a fault, an optional one a note, an outage a retry", async () => {
    const files = [textFile("summary.csv", "a,1"), textFile("note.md", "opt")];
    const probe = (verifier: Verifier, given: Files = files, format?: JsonObject) =>
      probeWitnessFiles({
        contract: emptyContract(format, UNIT),
        verify: verifier,
        task: { taskId: "t-req", family: "analysis", publicInput: null, hidden: null },
        witness: { answer: { files: given.map(({ path }) => path).toSorted() }, files: given },
        verdict: { kind: "pass", objective: 0.9 },
        signal: new AbortController().signal,
      });
    const scored = () => ({ objective: 1 });
    const advised = await probe(
      graded((_task, answer, held) => at(held, "summary.csv") !== undefined && listed(answer, held), scored),
    );
    expect(advised).toEqual({
      fault: null,
      retry: null,
      notes: [matching(/\[unchecked-file:t-req:note\.md\]/u)],
    });
    const blind = await probe(
      graded(() => true, scored),
      files.slice(0, 1),
    );
    expect(blind.fault).toContain("[files:t-req]");
    const offline = { kind: "non-result", reason: "sandbox offline" } as const;
    for (const [given, format, when, retry] of [
      [files, undefined, 0, offline.reason],
      [files, undefined, 1, offline.reason],
      [[], undefined, 0, null],
      [files, { type: "object" }, 0, null],
    ] as const) {
      const outage: Verifier = async (_task, _answer, _signal, held = []) =>
        held.length === when ? offline : FAILS;
      expect(await probe(outage, given, format)).toEqual({ fault: null, retry, notes: [] });
    }
  });
});
