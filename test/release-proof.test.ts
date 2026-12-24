import { settleReading } from "../src/campaign/round.ts";
import { append } from "../src/kernel/log.ts";
import { ranUnder } from "../src/kernel/solves.ts";
import { appendFileSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "../src/meta/filesystem.ts";
import { asRecord, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { SEED_FILE } from "../tools/runs/registry.ts";
import { checkReleaseProofs } from "../tools/runtime/release-proof.ts";
import { afterAll, expect, it } from "bun:test";
import { lay } from "./helpers/lay.ts";
import { containing } from "./helpers/matchers.ts";
import {
  CHECKER,
  harnessOf,
  HEAD,
  MODELS,
  type ProofRun,
  proposed,
  solvesOf,
  spelled,
  STARTER,
  writeProofRun,
} from "./helpers/proof-run.ts";

const fixture = mkdtempSync(join(tmpdir(), "ana-proofs-"));
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const proof = (name: string, run: ProofRun = {}): string =>
  writeProofRun(join(fixture, name.replaceAll(/\W+/gu, "-")), run);
const check = (tag: string, proofs: readonly string[], waiveProof: string | null = null) =>
  checkReleaseProofs({ tag, headSha: HEAD, proofs, waiveProof });
const seatsOn = (model: string, reviewer = model, builder = "high") => ({
  builder: { model, effort: builder },
  examiner: { model, effort: "high" },
  reviewer: { model: reviewer, effort: "high" },
});
const reopened = (family: keyof typeof MODELS, over: JsonObject): Pick<ProofRun, "tail"> => ({
  tail: ({ emit }) => {
    const model = MODELS[family];
    emit("campaign.opened", {
      project: "buffer",
      prompt: "buffer",
      seats: seatsOn(model),
      solver: { model, effort: "medium" },
      ...over,
    });
  },
});
const marked = (ids: readonly string[]) => new Map(ids.map((id) => [id, "wrong"] as const));

it("scales the bar by version, reads each campaign once at its longest copy, and blocks a major release until waived", () => {
  const cell = (
    family: "claude" | "openai-codex",
    domain: string,
    confirmed: number,
    project = `${domain}-run-1`,
  ) => proof(`${family}-${domain}-${String(confirmed)}-${project}`, { family, domain, confirmed, project });
  const [claudeOne, codexOne] = [cell("claude", "buffer", 1), cell("openai-codex", "buffer", 1)];
  const [claudeTwo, codexTwo] = [cell("claude", "buffer", 2), cell("openai-codex", "buffer", 2)];
  const [claudeTruss, codexTruss] = [cell("claude", "truss", 2), cell("openai-codex", "truss", 2)];
  const claudeTrussOne = cell("claude", "truss", 1);
  const others = (["antigravity", "openrouter"] as const).map((family) =>
    proof(family, { family, ...reopened(family, { seats: seatsOn(MODELS[family], MODELS[family], "low") }) }),
  );
  const overturned = proof("overturned-copy", {
    project: "buffer-run-1",
    settle: (log, recorded) => {
      const passes = solvesOf(recorded, "g-1a", harnessOf(1), "pass").slice(0, 6);
      settleReading(log, "g-1a", new Map(), marked(passes));
    },
  });
  const single = "confirmed promotions in a single campaign";
  const cases: readonly (readonly [string, readonly string[], ...string[]])[] = [
    ["v0.15.1", [claudeOne, codexOne, ...others]],
    ["v0.15.1", [codexOne], "missing fresh claude proof"],
    ["v0.15.1", [claudeOne, overturned, codexOne], "claude proof reached 0/1"],
    ["v0.15.1", [overturned, claudeOne, codexOne], "claude proof reached 0/1"],
    ["v0.16.0", [claudeOne, codexTwo], "claude proof reached 1/2"],
    ["v0.16.0", [claudeTwo, claudeOne, codexTwo]],
    ["v0.16.0", [claudeOne, claudeTwo, codexTwo]],
    ["v1.0.0", [claudeTwo, claudeTruss, codexTwo, codexTruss]],
    [
      "v1.0.0",
      [claudeTwo, claudeTrussOne, codexTwo, codexTruss],
      `claude proofs cover 1 domain with >= 2 ${single}`,
    ],
    [
      "v1.0.0",
      [claudeOne, claudeTrussOne, codexTwo, codexTruss],
      `claude proof reached at most 1/2 ${single}`,
    ],
    ...(
      [
        ["buffer prompt two", "buffer-run-2"],
        ["buffer", "another-name"],
      ] as const
    ).map(
      ([prompt, project]) =>
        [
          "v1.0.0",
          [claudeTwo, cell("claude", prompt, 2, project), codexTwo, codexTruss],
          "claude proofs cover 1 domain",
        ] as const,
    ),
    [
      "v1.0.0",
      [claudeTwo, claudeTruss, cell("openai-codex", "kernel", 2), cell("openai-codex", "seating", 2)],
      "proofs share 0 domains across claude + openai-codex",
    ],
    [
      "v1.0.0",
      [
        cell("claude", "prompt alpha", 2, "buffer-a"),
        cell("claude", "prompt beta", 2, "truss-b"),
        cell("openai-codex", "prompt alpha", 2, "truss-b"),
        cell("openai-codex", "prompt beta", 2, "buffer-a"),
      ],
      "proofs share 0 domains",
    ],
  ];
  for (const [tag, proofs, ...notes] of cases) {
    const read = check(tag, proofs);
    const met = notes.length === 0;
    expect(read.notes).toEqual(notes.map((note) => containing(note)));
    expect(read).toMatchObject({ met, blocking: tag === "v1.0.0" && !met });
    expect(read.lines.some((line) => line.includes("inter-run spread"))).toBe(met && tag !== "v0.15.1");
  }
  expect(check("v0.15.1", [claudeOne, codexOne, ...others]).verified).toEqual(
    [
      `${MODELS.claude} high`,
      `${MODELS["openai-codex"]} high`,
      `${MODELS.antigravity} high then low`,
      `${MODELS.openrouter} high then low`,
    ].map((seats) => containing(`(${seats}/high/high/medium): 1 confirmed promotion at`)),
  );
  expect(check("v1.0.0", [])).toMatchObject({ met: false, blocking: true, waived: false });
  const waived = check("v1.0.0", [], "operator approved dry run");
  expect(waived).toMatchObject({ met: false, blocking: false, waived: true });
  expect(waived.lines[0]).toContain("waived via --waive-proof (operator approved dry run)");
});

it("counts a fresh promotion only on tasks proposed after the checkpoint it promotes", () => {
  const codex = proof("codex-fresh", { family: "openai-codex" });
  const promotedOn = (when: "before" | "after") =>
    check("v0.15.1", [
      proof(`fresh-incumbent-${when}`, {
        confirmed: 0,
        edits: { "campaign.opened": (data) => ({ ...data, freshIncumbent: true }) },
        tail: ({ emit, compare, promote }) => {
          const outcomes = spelled("p-1", "PF PP");
          if (when === "before") proposed(emit, Object.keys(outcomes), "x-pre");
          emit("build.checkpoint", { harness: harnessOf(1), incumbent: STARTER });
          compare("g-1a", [STARTER, harnessOf(1)], outcomes);
          promote(harnessOf(1), STARTER);
        },
      }),
      codex,
    ]);
  const after = promotedOn("after");
  expect([after.met, promotedOn("before").met]).toEqual([true, false]);
  expect(after.verified[0]).toContain("1 fresh promotion at");
});

const SOUND = "recommended bar met";
const NONE = "claude proof reached 0/1 confirmed promotions";
const more = (extra: JsonObject) => (data: JsonObject) => ({ ...data, ...extra });
const edited = (kind: keyof NonNullable<ProofRun["edits"]>, extra: JsonObject): ProofRun => ({
  edits: { [kind]: more(extra) },
});
const without = (seat: string): ProofRun => ({
  edits: {
    "campaign.opened": (data) => ({
      ...data,
      seats: Object.fromEntries(Object.entries(asRecord(data.seats) ?? {}).filter(([name]) => name !== seat)),
    }),
  },
});
const instruments = (second: string) =>
  edited("checker.read", {
    rows: ["author", second].map((instrument, i) => ({ id: `c${String(i)}`, instrument })),
  });
const emits = (...events: Parameters<Parameters<NonNullable<ProofRun["tail"]>>[0]["emit"]>[]): ProofRun => ({
  tail: ({ emit }) => {
    for (const [kind, data] of events) emit(kind, data);
  },
});
const servedBy = (stopReason: string, ...responseModels: string[]): ProofRun =>
  emits(
    ["solve.turn", { solve: "s-x", turn: 1, stopReason, responseModel: responseModels[0] ?? "" }],
    ["solve.finished", { solve: "s-x", ending: { outcome: "pass" }, responseModels }],
  );
const disputed = (task: string, late = "PF PP", by = "settled"): Pick<ProofRun, "tail" | "settle"> => ({
  tail: ({ compare, emit }) => {
    compare("g-late", [harnessOf(1), harnessOf(8)], { [task]: "PF PP", ...spelled("late", late) });
    if (by === "retired") emit("task.state", { version: task, state: "refused", by: "examiner" });
  },
  settle: (log, recorded) => {
    const [rejected = ""] = solvesOf(recorded, "g-late", harnessOf(1), "fail");
    if (by === "auditor") append(log, "referee.finding", { solve: rejected, ruling: "check-defect" });
    else settleReading(log, "g-late", new Map([[rejected, "check-defect"]]));
  },
});
const elsewhere = (task: string) => ({ after: { ...spelled("p-1", "PP FF"), ...spelled("c-1", task) } });
const receiptAs = (...names: string[]): ProofRun => ({
  settle: (log) => {
    const [first = "", ...rest] = names;
    const at = (name: string) => join(dirname(log), name);
    renameSync(at("launch-run-1.json"), at(first));
    for (const name of rest) lay(dirname(log), { [name]: JSON.stringify({ commit: HEAD, dirty: false }) });
  },
});

const cases: Readonly<Record<string, readonly [ProofRun, string]>> = {
  "another commit": [{ receipt: { commit: "b".repeat(40) } }, "not stack top"],
  "receipt after the run began": [{ receipt: { at: "2026-12-09T00:00:01.000Z" } }, "post-dates"],
  "receipt without a time": [{ receipt: { at: undefined } }, "post-dates or cannot verify"],
  "uncommitted changes": [{ receipt: { dirty: true } }, "recorded uncommitted changes"],
  "no word on uncommitted changes": [{ receipt: { dirty: undefined } }, "omitted dirty: false"],
  "a receipt that is no run's": [receiptAs("launch-other.json"), "sequence starting at run-1"],
  "receipts from run 0": [receiptAs("launch-run-0.json"), "sequence starting at run-1"],
  "receipts from run 2": [receiptAs("launch-run-2.json"), "sequence starting at run-1"],
  "receipts with a gap": [receiptAs("launch-run-1.json", "launch-run-3.json"), "sequence starting at run-1"],
  "a seeded run": [{ settle: (log) => lay(dirname(log), { [SEED_FILE]: "{}" }) }, "seeded run"],
  "a log that lies elsewhere": [
    {
      settle: (log) => {
        renameSync(log, `${dirname(log)}.jsonl`);
        symlinkSync(`${dirname(log)}.jsonl`, log);
      },
    },
    "resolves outside its run directory",
  ],
  "a torn log": [{ settle: (log) => appendFileSync(log, '{"at":"') }, "torn trailing line"],
  "two families": [
    edited("referee.draft", { model: MODELS["openai-codex"] }),
    "mixed model providers (claude, openai-codex)",
  ],
  "solver changed on reopening": [
    reopened("claude", { solver: { model: MODELS.claude, effort: "high" } }),
    "the solver changed",
  ],
  "reviewer changed on reopening": [
    reopened("claude", { seats: seatsOn(MODELS.claude, MODELS["openai-codex"]) }),
    "mixed model providers",
  ],
  "synthetic model": [{ family: "faux" }, "synthetic faux provider"],
  "another model answered": [
    servedBy("stop", "claude-opus-5-5", "claude-sonnet-5-5"),
    "observed responseModel claude-sonnet-5-5",
  ],
  "another model on a turn that failed": [servedBy("error", "claude-sonnet-5-5"), SOUND],
  "no solver": [edited("campaign.opened", { solver: null }), "missing seat record"],
  "no builder": [without("builder"), "missing seat record"],
  "no examiner": [without("examiner"), "missing seat record"],
  "no reviewer": [without("reviewer"), "missing seat record"],
  unfrozen: [{ edits: { "contract.frozen": () => null } }, "never frozen"],
  "frozen with a fault": [edited("contract.frozen", { faults: 1 }), "frozen despite faults"],
  "frozen on the operator's word": [
    edited("contract.frozen", { despite: "accepted" }),
    "frozen despite faults",
  ],
  "no audit": [{ edits: { "referee.draft": () => null } }, "no independent audit"],
  "unsound audit": [edited("referee.draft", { verdict: "unsound" }), "did not return sound"],
  "another exam audited": [
    edited("referee.draft", { instrumentDigest: "older" }),
    "audited exam instrument differs",
  ],
  "unadmitted check": [instruments("author"), "unadmitted instrument(s): c1"],
  "unadmitted judge": [instruments("judge"), "unadmitted instrument(s): c1"],
  "unadmitted checker of a task": [
    emits(["task.proposed", { version: "v-ext", taskId: "x-1-001", checker: "e".repeat(64) }]),
    "unadmitted task checker",
  ],
  "no powered control": [{ promoted: ["FF PP"] }, "no powered A/A control"],
  "false control": [{ promoted: ["FP PP", "PF PP"] }, "A/A false step"],
  reverted: [emits(["harness.reverted", { harness: STARTER }]), "recorded 1 revert"],
  "promoted on the operator's word": [edited("harness.promoted", { despite: "override" }), NONE],
  "step on today's labels alone": [edited("comparison.reported", { reading: "no-step" }), NONE],
  "found faulty after the freeze": [
    emits(["checker.read", { ...CHECKER, rows: [], faults: ["c0 gives two verdicts on one answer"] }]),
    "read faulty later",
  ],
  "gain on the promotion's own tasks alone": [elsewhere("PP PP"), NONE],
  "unseen gain lost to a later defect": [{ ...elsewhere("PP FF"), ...disputed("c-1-0") }, NONE],
  "control task found defective later": [disputed("p-1-0", "PP PP"), "no powered A/A control"],
  "promotion task found defective later": [disputed("p-1-0"), NONE],
  "unseen task found defective later": [disputed("c-1-0"), NONE],
  "unseen task the Auditor found defective later": [disputed("c-1-0", "PF PP", "auditor"), NONE],
  "retired task found defective later": [disputed("c-1-0", "PF PP", "retired"), NONE],
  "unrelated task found defective later": [disputed("late-0"), SOUND],
  "starter passes on one task found wrong": [
    {
      settle: (log, recorded) => {
        const passes = solvesOf(recorded, "g-1s", harnessOf(1), "pass").slice(0, 2);
        settleReading(log, "g-1s", new Map(), marked(passes));
      },
    },
    NONE,
  ],
  "step that stands on reference passes found wrong": [
    {
      promoted: ["PP PP"],
      settle: (log, recorded) => {
        const oneEach = new Map(
          ranUnder(recorded).flatMap(({ id, start, under }) =>
            start.comparison === "g-1a" && under.harness === harnessOf(0) ? [[under.task, id] as const] : [],
          ),
        );
        settleReading(log, "g-1a", new Map(), marked([...oneEach.values()]));
      },
    },
    SOUND,
  ],
  "comparison stopped at its cap": [
    {
      tail: ({ compare }) =>
        compare("g-cap", [harnessOf(1), harnessOf(8)], spelled("cap", "FP PP", "PF PP"), "not-scored"),
    },
    SOUND,
  ],
  "starter read stopped on check defects, then read again": [
    {
      confirmed: 0,
      tail: ({ compare, promote }) => {
        compare("g-1a", [harnessOf(0), harnessOf(1)], spelled("p-1", "PF PP"));
        promote(harnessOf(1), harnessOf(0));
        const early = { "c-1-0": "PP FF", "c-1-1": "PP FF" };
        compare("g-1s", [harnessOf(1), STARTER], early, "check-defects");
        compare("g-2s", [harnessOf(1), STARTER], spelled("c-2", "PP FF"));
      },
    },
    SOUND,
  ],
};
const codex = proof("codex", { family: "openai-codex" });
it.each(Object.entries(cases))("reads a proof with %s as its log stands", (name, [run, said]) => {
  const read = check("v0.15.1", [proof(name, run), codex]);
  expect(read.lines.join("\n")).toContain(said);
  expect(read.met).toBe(said === SOUND);
});

it("needs a promotion of its own step for each starter read of a harness promoted twice", () => {
  const twice = proof("codex-twice", { family: "openai-codex", confirmed: 2 });
  for (const step of ["own", "earlier", "none"]) {
    const again = proof(`promoted-again-${step}`, {
      tail: ({ compare, promote }) => {
        const [kept, between] = [harnessOf(1), harnessOf(2)];
        promote(between, kept);
        if (step === "earlier") {
          compare("g-earlier", [between, kept], spelled("e", "PF PP"));
          promote(kept, between);
          promote(between, kept);
        }
        compare("g-again", [between, kept], spelled("again", step === "own" ? "PF PP" : "PP PP"));
        promote(kept, between);
        compare("g-2s", [kept, STARTER], spelled("c-2", "PP FF"));
      },
    });
    expect(check("v0.16.0", [again, twice]).met, step).toBe(step === "own");
  }
});
