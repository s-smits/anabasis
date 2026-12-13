import { afterAll, describe, expect, it } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { AgentTool } from "../src/agent/session.ts";
import { systemPrompt } from "../src/examiner/prompt.ts";
import { feasibleOf, writing } from "../src/examiner/write.ts";
import type { Objective } from "../src/kernel/contract.ts";
import { acceptedAnswers, contentOf } from "../src/kernel/history.ts";
import { append, read } from "../src/kernel/log.ts";
import { poolOf } from "../src/kernel/reports.ts";
import { taskVersion } from "../src/kernel/task.ts";
import type { Verifier } from "../src/kernel/verify.ts";
import { sha256 } from "../src/meta/digest.ts";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { asRecord, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { instance, invoke, seat, sweep, toolOf } from "./helpers/examiner-seat.ts";

const ANSWER = { answer: "49", unit: "N" };

afterAll(sweep);

const spelled = (base: number) => {
  const { family, public_input, hidden } = instance(base);
  return { family, public_input, hidden };
};

const textOf = (res: Awaited<ReturnType<typeof invoke>>) =>
  res.output?.[0]?.type === "text" ? res.output[0].text : "";

const tryVal = (tool: AgentTool, id: string, base: number, val: number | string, contrast?: boolean) =>
  invoke(tool, id, {
    ...spelled(base),
    answer: { answer: String(val), unit: "N" },
    ...(contrast === undefined ? {} : { contrast }),
  }).then(textOf);

const unitHigher: Objective = {
  quantity: "weighted score",
  direction: "higher",
  scale: "unit",
  items: [{ id: "acc", weight: 1, kind: "code" }],
};

describe("try_answer contrast diagnostic", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ana-contrast-")));
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("isolates specialist proofs, ceilings, planted guards, checked refs, and retained workspace bytes", async () => {
    let verifyCalls = 0;
    const scoreByAnswer: Verifier = async (_task, answer) => {
      verifyCalls += 1;
      const val = Number(asRecord(answer)?.answer);
      if (!Number.isFinite(val) || val < 0) return { kind: "fail", blocking: ["check-product"] };
      return { kind: "pass", objective: val, scores: { acc: val } };
    };
    const s = seat("write", []);
    const mode = writing(
      { ...s.request, contract: { ...s.request.contract, objective: unitHigher }, verify: scoreByAnswer },
      undefined,
    );
    const tryTool = toolOf(mode, "try_answer");
    const proposeTool = toolOf(mode, "propose_tasks");
    const checkArgs = (args: JsonObject) => {
      validateToolArguments(tryTool, { type: "toolCall", id: "", name: tryTool.name, arguments: args });
    };
    expect(() => checkArgs({ ...spelled(1), answer: ANSWER, contrast: true })).not.toThrow();
    expect(() => checkArgs({ ...spelled(1), answer: ANSWER, contrast: false })).not.toThrow();
    expect(() => checkArgs({ ...spelled(1), answer: ANSWER, contrast: "yes" })).toThrow("contrast");

    const beforeSpec = await tryVal(tryTool, "c0", 1, 0.5, true);
    expect(beforeSpec).toContain("No passing specialist try_answer");
    expect(beforeSpec).not.toContain("Instance reference:");
    expect(verifyCalls).toBe(0);

    const specReply = await tryVal(tryTool, "s1", 1, 0.8, false);
    const ref1 = /Instance reference: (\w+)\./u.exec(specReply)?.[1];
    expect(ref1).toBeDefined();
    expect(verifyCalls).toBe(1);

    const invertedReply = await tryVal(tryTool, "c1", 1, 0.95, true);
    expect(invertedReply).toContain("Warning: contrast beat specialist (comparison delta +0.15");
    expect(invertedReply).toContain("contrast 0.95 vs specialist 0.8");
    expect(invertedReply).toContain("specialist proof unchanged");
    expect(invertedReply).not.toContain("Instance reference:");

    await invoke(proposeTool, "p1", { tasks: [{ reference: String(ref1) }] });
    expect(s.of("task.feasible")).toHaveLength(1);
    expect(s.of("task.feasible")[0]).toMatchObject({
      answer: { answer: "0.8", unit: "N" },
      objective: { measure: 0.8 },
    });

    expect(await tryVal(tryTool, "c1b", 1, 0.99, true)).toContain("comparison delta +0.19");
    expect(s.of("task.feasible")).toHaveLength(1);
    const version1 = mode.result().held[0];
    expect(version1).toBeDefined();
    if (version1 !== undefined) {
      expect(poolOf(read(s.log)).bests.get(version1)).toBe(0.8);
      expect(acceptedAnswers(read(s.log), version1)).toEqual([
        { answer: { answer: "0.8", unit: "N" }, files: [] },
      ]);
    }

    const wsSeat = seat("write", []);
    const { answerFormat: _ws, ...wsBase } = wsSeat.request.contract;
    const specialistText = "specialist-output";
    const sharedPayload = "copied-input-table-row-".repeat(4);
    writeFileSync(join(home, "contrast-out.txt"), sharedPayload);
    const wsMode = writing(
      {
        ...wsSeat.request,
        contract: { ...wsBase, objective: unitHigher },
        verify: async (_t, _a, _s, files) => {
          const score = files?.[0]?.text === sharedPayload ? 0.4 : 0.9;
          return { kind: "pass", objective: score, scores: { acc: score } };
        },
      },
      { pinned: [] },
      { home },
    );
    const wsTry = toolOf(wsMode, "try_answer");
    const wsTask = { ...spelled(1), public_input: { base: 1, raw: sharedPayload } };
    await invoke(wsTry, "ws-s", { ...wsTask, files: [{ path: "out.txt", text: specialistText }] });
    expect(
      textOf(
        await invoke(wsTry, "ws-c", {
          ...wsTask,
          files: [{ path: "out.txt", text: { from_file: "contrast-out.txt" } }],
          contrast: true,
        }),
      ),
    ).toContain("comparison delta -0.5");
    expect(textOf(await invoke(toolOf(wsMode, "propose_tasks"), "ws-p", { tasks: [wsTask] }))).toContain(
      "-001: held out.",
    );
    const wsVersion = wsMode.result().held[0];
    expect(wsVersion).toBeDefined();
    if (wsVersion !== undefined) {
      expect(poolOf(read(wsSeat.log)).bests.get(wsVersion)).toBe(0.9);
      const retained = acceptedAnswers(read(wsSeat.log), wsVersion);
      expect(retained).toHaveLength(1);
      expect(retained[0]?.files).toMatchObject([
        { path: "out.txt", bytes: Buffer.byteLength(specialistText), sha256: sha256(specialistText) },
      ]);
    }
  });

  it("matches comparison delta and exact operand precision across all four objective shapes and the 14/16 inversion fixture", async () => {
    const shapes: readonly {
      readonly objective: Objective;
      readonly cases: readonly (readonly [number, number, string, string, string?])[];
    }[] = [
      {
        objective: unitHigher,
        cases: [
          [0.9, 0.89, "Contrast vs specialist: comparison delta -0.01", "contrast 0.89 vs specialist 0.9"],
          [
            0.9,
            0.91,
            "Warning: contrast beat specialist (comparison delta +0.01",
            "contrast 0.91 vs specialist 0.9",
          ],
          [
            0.8,
            0.809999999,
            "Warning: contrast stayed within comparison tie floor 0.01 (comparison delta +0.009999999",
            "contrast 0.809999999 vs specialist 0.8; acc=0.809999999",
            "0.81",
          ],
          [0.5, 0.5000001, "comparison delta +1e-7", "contrast 0.5000001 vs specialist 0.5"],
        ],
      },
      {
        objective: { quantity: "loss", direction: "lower", scale: "unit" },
        cases: [
          [0.2, 0.21, "Contrast vs specialist: comparison delta -0.01", "contrast 0.21 vs specialist 0.2"],
          [
            0.2,
            0.19,
            "Warning: contrast beat specialist (comparison delta +0.01",
            "contrast 0.19 vs specialist 0.2",
          ],
          [0.2, 0.20999, "comparison delta -0.00999", "contrast 0.20999 vs specialist 0.2"],
        ],
      },
      {
        objective: { quantity: "throughput", direction: "higher" },
        cases: [
          [10, 9.9, "Contrast vs specialist: comparison delta -0.01", "contrast 9.9 vs specialist 10"],
          [
            9.9,
            10,
            "Warning: contrast beat specialist (comparison delta +0.01",
            "contrast 10 vs specialist 9.9",
          ],
          [
            -10,
            -9.9,
            "Warning: contrast beat specialist (comparison delta +0.01",
            "contrast -9.9 vs specialist -10",
          ],
          [
            -10,
            10,
            "Warning: contrast beat specialist (comparison delta +1",
            "contrast 10 vs specialist -10",
          ],
          [0, 1e-13, "comparison delta 0", "contrast 1e-13 vs specialist 0"],
        ],
      },
      {
        objective: { quantity: "mass", direction: "lower" },
        cases: [
          [1.485, 1.5, "Contrast vs specialist: comparison delta -0.01", "contrast 1.5 vs specialist 1.485"],
          [
            1.5,
            1.485,
            "Warning: contrast beat specialist (comparison delta +0.01",
            "contrast 1.485 vs specialist 1.5",
          ],
          [1.485, 1.499, "comparison tie floor 0.01", "contrast 1.499 vs specialist 1.485"],
          [
            -9.9,
            -10,
            "Warning: contrast beat specialist (comparison delta +0.01",
            "contrast -10 vs specialist -9.9",
          ],
        ],
      },
    ];
    for (const [shapeIdx, shape] of shapes.entries()) {
      const shSeat = seat("write", []);
      const shMode = writing(
        {
          ...shSeat.request,
          contract: { ...shSeat.request.contract, objective: shape.objective },
          verify: async (_t, a) => {
            const val = Number(asRecord(a)?.answer);
            return shape.objective.items === undefined
              ? { kind: "pass", objective: val }
              : { kind: "pass", objective: val, scores: { acc: val } };
          },
        },
        undefined,
      );
      const shTry = toolOf(shMode, "try_answer");
      for (const [caseIdx, [spec, cont, expectedMsg, expectedPair, forbidden]] of shape.cases.entries()) {
        const base = shapeIdx * 20 + caseIdx + 1;
        await tryVal(shTry, `sp-${String(base)}`, base, spec);
        const reply = await tryVal(shTry, `ct-${String(base)}`, base, cont, true);
        expect(reply).toContain(expectedMsg);
        expect(reply).toContain(expectedPair);
        if (forbidden !== undefined) expect(reply).not.toContain(forbidden);
      }
    }

    const invSeat = seat("write", []);
    const invMode = writing(
      {
        ...invSeat.request,
        contract: {
          ...invSeat.request.contract,
          objective: {
            quantity: "interval skill",
            direction: "higher",
            scale: "unit",
            items: [{ id: "interval-skill", weight: 1, kind: "code" }],
          },
        },
        verify: async (task, answer) => {
          const halfWidth = Number(asRecord(answer)?.answer);
          const err = Number(asRecord(task.hidden)?.err);
          const winkler = 2 * halfWidth + (err > halfWidth ? (2 / 0.05) * (err - halfWidth) : 0);
          const score = 1 / (1 + winkler);
          return { kind: "pass", objective: score, scores: { "interval-skill": score } };
        },
      },
      undefined,
    );
    const invTry = toolOf(invMode, "try_answer");
    let lastTally = "";
    for (let i = 0; i < 16; i += 1) {
      const task = { family: "interval", public_input: { id: i }, hidden: { err: i < 14 ? 0.5 : 1.7 } };
      await invoke(invTry, `is-${String(i)}`, { ...task, answer: { answer: "1.96", unit: "N" } });
      lastTally = textOf(
        await invoke(invTry, `ic-${String(i)}`, {
          ...task,
          answer: { answer: "1.568", unit: "N" },
          contrast: true,
        }),
      );
    }
    expect(lastTally).toContain(
      "Ask contrasts (latest passing contrast per active instance, 16 instances): 2 discriminated, 0 flat, 14 inverted.",
    );
  });

  it("reconciles specialist identity, opening reservations after restart, ungated proposals, and ambiguous duplicates", async () => {
    const idSeat = seat("write", []);
    const idVerifier: Verifier = async (task, answer) => {
      const raw = Number(asRecord(answer)?.answer);
      if (task.taskId !== "try" && raw === 0.9) return { kind: "pass", objective: 0.7, scores: { acc: 0.7 } };
      if (task.taskId !== "try" && raw === 0.88) return { kind: "fail", blocking: ["check-product"] };
      if (task.taskId !== "try" && raw === 0.6)
        return { kind: "pass", objective: 0.95, scores: { acc: 0.95 } };
      return { kind: "pass", objective: raw, scores: { acc: raw } };
    };
    const idReq = {
      ...idSeat.request,
      contract: { ...idSeat.request.contract, objective: unitHigher },
      verify: idVerifier,
    };
    const idMode = writing(idReq, undefined);
    const idTry = toolOf(idMode, "try_answer");
    const idPropose = toolOf(idMode, "propose_tasks");

    await tryVal(idTry, "s-down", 1, 0.9);
    await invoke(idPropose, "p-down", { tasks: [spelled(1)] });
    const currentDown = await tryVal(idTry, "c-down-cur", 1, 0.8, true);
    const resumed = writing({ ...idReq, id: "x-2" }, undefined);
    const resumedTry = toolOf(resumed, "try_answer");
    expect(currentDown).toContain("Warning: contrast beat specialist (comparison delta +0.1");
    expect(await tryVal(resumedTry, "c-down-res", 1, 0.8, true)).toContain("comparison delta +0.1");
    expect(
      textOf(
        await invoke(toolOf(resumed, "propose_tasks"), "p-bad-ref", {
          tasks: [{ reference: "nonexistent-from-contrast" }],
        }),
      ),
    ).toContain("Known references: none");

    await tryVal(resumedTry, "res-lower", 1, 0.5);
    expect(await tryVal(resumedTry, "c-still-07", 1, 0.8, true)).toContain("comparison delta +0.1");

    await tryVal(idTry, "s-fail", 2, 0.88);
    await invoke(idPropose, "p-fail", { tasks: [spelled(2)] });
    expect(await tryVal(idTry, "c-fail-cur", 2, 0.8, true)).toContain("No passing specialist try_answer");
    expect(
      await tryVal(
        toolOf(writing({ ...idReq, id: "x-3" }, undefined), "try_answer"),
        "c-fail-res",
        2,
        0.8,
        true,
      ),
    ).toContain("No passing specialist try_answer");

    await tryVal(idTry, "s-same", 3, 0.8);
    expect(await tryVal(idTry, "c-same-draft", 3, 0.6, true)).toContain("comparison delta -0.2");
    await invoke(idPropose, "p-same", { tasks: [spelled(3)] });
    await tryVal(idTry, "s-4", 4, 0.9);
    expect(await tryVal(idTry, "c-4", 4, 0.7, true)).toContain(
      "2 instances): 1 discriminated, 0 flat, 1 inverted.",
    );
    expect(await tryVal(idTry, "c-same-perm", 3, 0.6, true)).toContain(
      "3 instances): 1 discriminated, 0 flat, 2 inverted.",
    );

    const dupSeat = seat("write", []);
    const makeExamTask = (
      taskId: string,
      base: number,
      score: number,
      state: "held" | "released" | "disputed" | "retired",
      withContent: boolean,
    ) => {
      const task = {
        taskId,
        family: spelled(base).family,
        publicInput: spelled(base).public_input,
        hidden: spelled(base).hidden,
      };
      const ver = taskVersion(dupSeat.request.pack(task));
      append(dupSeat.log, "task.proposed", {
        version: ver,
        taskId,
        family: task.family,
        ...(withContent ? { content: contentOf(task) } : {}),
      });
      append(dupSeat.log, "task.gate", { version: ver, gate: 1, outcome: "passed" });
      if (state === "retired") {
        append(dupSeat.log, "task.state", {
          version: ver,
          state: "refused",
          by: "examiner",
          reason: "retired",
        });
      } else if (state !== "held") {
        append(dupSeat.log, "task.state", { version: ver, state });
      }
      append(dupSeat.log, "task.feasible", {
        version: ver,
        session: "open",
        ...feasibleOf(
          dupSeat.log,
          { ...dupSeat.request.contract, objective: unitHigher },
          { kind: "pass", objective: score, scores: { acc: score } },
          { answer: String(score), unit: "N" },
        ),
      });
      return task;
    };
    const openingTask = makeExamTask("open-001", 10, 0.8, "held", true);
    const releasedTask = makeExamTask("open-rel", 11, 0.85, "released", true);
    const disputedTask = makeExamTask("open-disp", 12, 0.75, "disputed", true);
    makeExamTask("open-ret-new", 13, 0.8, "retired", true);
    const retiredOpeningLegacy = makeExamTask("open-ret-old", 14, 0.8, "retired", false);
    const ungatedSpelled = { ...spelled(15), family: "ungated-fam" };
    const ungatedTask = {
      taskId: "x-cut-001",
      family: ungatedSpelled.family,
      publicInput: ungatedSpelled.public_input,
      hidden: ungatedSpelled.hidden,
    };
    append(dupSeat.log, "task.proposed", {
      version: taskVersion(dupSeat.request.pack(ungatedTask)),
      taskId: ungatedTask.taskId,
      session: "x-cut",
      task: ungatedTask,
    });
    const retiredDup = { ...openingTask, taskId: "x-0-001" };
    const retiredVer = taskVersion(dupSeat.request.pack(retiredDup));
    append(dupSeat.log, "task.proposed", {
      version: retiredVer,
      taskId: retiredDup.taskId,
      session: "x-0",
      task: retiredDup,
    });
    append(dupSeat.log, "task.gate", { version: retiredVer, gate: 1, outcome: "passed" });
    append(dupSeat.log, "task.state", {
      version: retiredVer,
      state: "refused",
      by: "examiner",
      reason: "retired",
    });

    let dupVerifyCalls = 0;
    const dupMode = writing(
      {
        ...dupSeat.request,
        tasks: [openingTask, releasedTask, disputedTask, ungatedTask],
        reserved: [contentOf(retiredOpeningLegacy)],
        contract: { ...dupSeat.request.contract, objective: unitHigher },
        verify: async (_t, a) => {
          dupVerifyCalls += 1;
          const val = Number(asRecord(a)?.answer);
          return { kind: "pass", objective: val, scores: { acc: val } };
        },
      },
      undefined,
    );
    const dupTry = toolOf(dupMode, "try_answer");
    const dupPropose = toolOf(dupMode, "propose_tasks");

    expect(await tryVal(dupTry, "dup-open", 10, 0.6, true)).toContain("comparison delta -0.2");
    expect(await tryVal(dupTry, "dup-rel", 11, 0.65, true)).toContain("comparison delta -0.2");
    expect(await tryVal(dupTry, "dup-disp", 12, 0.55, true)).toContain("comparison delta -0.2");
    expect(dupVerifyCalls).toBe(3);

    const openSpecRef = /Instance reference: (\w+)\./u.exec(await tryVal(dupTry, "dup-spec", 10, 0.85))?.[1];
    expect(openSpecRef).toBeDefined();
    expect(
      textOf(await invoke(dupPropose, "dup-repropose", { tasks: [{ reference: String(openSpecRef) }] })),
    ).toContain("An instance an earlier session wrote was not taken again.");

    await tryVal(dupTry, "ret-new-s", 13, 0.9);
    expect(await tryVal(dupTry, "ret-new-c", 13, 0.5, true)).toContain(
      "inactive or gate-refused draft not tallied",
    );
    expect(textOf(await invoke(dupPropose, "ret-new-p", { tasks: [spelled(13)] }))).toContain(
      "An instance an earlier session wrote was not taken again.",
    );

    await tryVal(dupTry, "ret-old-s", 14, 0.9);
    expect(await tryVal(dupTry, "ret-old-c", 14, 0.5, true)).toContain(
      "inactive or gate-refused draft not tallied",
    );
    expect(textOf(await invoke(dupPropose, "ret-old-p", { tasks: [spelled(14)] }))).toContain(
      "An instance an earlier session wrote was not taken again.",
    );

    expect(textOf(await invoke(dupPropose, "ungated-p", { tasks: [ungatedSpelled] }))).toContain(
      "-001: held out.",
    );
    await invoke(dupTry, "ungated-s", { ...ungatedSpelled, answer: { answer: "0.9", unit: "N" } });
    expect(
      textOf(
        await invoke(dupTry, "ungated-c", {
          ...ungatedSpelled,
          answer: { answer: "0.5", unit: "N" },
          contrast: true,
        }),
      ),
    ).toContain("3 instances): 3 discriminated, 0 flat, 0 inverted.");
    const retireUngated = textOf(
      await invoke(toolOf(dupMode, "retire_tasks"), "retire-ungated", {
        tasks: ["x-cut-001"],
        reason: "stale",
      }),
    );
    expect(retireUngated).toContain("Skipped x-cut-001: not an active held-out task.");
    expect(await tryVal(dupTry, "dup-check-ungated-kept", 11, 0.65, true)).toContain(
      "3 instances): 3 discriminated, 0 flat, 0 inverted.",
    );

    const secondActive = { ...openingTask, taskId: "x-0-002" };
    const secondVer = taskVersion(dupSeat.request.pack(secondActive));
    append(dupSeat.log, "task.proposed", {
      version: secondVer,
      taskId: secondActive.taskId,
      session: "x-0",
      task: secondActive,
    });
    append(dupSeat.log, "task.gate", { version: secondVer, gate: 1, outcome: "passed" });
    const callsBeforeAmb = dupVerifyCalls;
    expect(await tryVal(dupTry, "dup-amb-c", 10, 0.6, true)).toContain(
      "Multiple active exam tasks share this content",
    );
    expect(await tryVal(dupTry, "dup-amb-s", 10, 0.99)).toContain(
      "Multiple active exam tasks share this content",
    );
    expect(dupVerifyCalls).toBe(callsBeforeAmb);
  });

  it("blocks stale concurrent specialist, contrast, admission, retirement, cancellation, and ask-wake completions", async () => {
    const s = seat("write", []);
    const gates = new Map<string, () => void>();
    const waitOn = (key: string) =>
      new Promise<void>((resolve) => {
        gates.set(key, resolve);
      });
    let failAdmit93 = false;
    const mode = writing(
      {
        ...s.request,
        limits: { ...s.request.limits, puts: 24 },
        wanted: 20,
        contract: { ...s.request.contract, objective: unitHigher },
        verify: async (task, a) => {
          const val = Number(asRecord(a)?.answer);
          if (task.taskId !== "try" && val === 0.91) await waitOn("admit-upgrade");
          else if (task.taskId !== "try" && val === 0.92) {
            await waitOn("admit-inferior");
            return { kind: "pass", objective: 0.8, scores: { acc: 0.8 } };
          } else if (task.taskId !== "try" && val === 0.93) {
            await waitOn("admit-fail");
            if (failAdmit93) return { kind: "fail", blocking: ["check-product"] };
          } else if (task.taskId !== "try" && val === 0.96) {
            await waitOn("admit-equal");
            return { kind: "pass", objective: 0.95, scores: { acc: 0.95 } };
          } else if (task.taskId !== "try" && val === 0.94) await waitOn("admit-retire");
          else if (task.taskId !== "try" && val === 0.97) await waitOn("admit-cancel");
          else if (task.taskId !== "try" && val === 0.98) await waitOn(`admit-batch-${task.taskId}`);
          else if (val === 0.81) await waitOn("contrast-upgrade");
          else if (val === 0.61) await waitOn("contrast-admit");
          else if (val === 0.82) await waitOn("spec-stale-best");
          else if (val === 0.83) await waitOn("spec-retire");
          else if (val === 0.84) await waitOn("spec-draft-admit");
          else if (val === 0.86) await waitOn("spec-ask");
          return { kind: "pass", objective: val, scores: { acc: val } };
        },
      },
      undefined,
    );
    const tryTool = toolOf(mode, "try_answer");
    const proposeTool = toolOf(mode, "propose_tasks");
    const retireTool = toolOf(mode, "retire_tasks");

    await tryVal(tryTool, "s1", 1, 0.7);
    const pUpgrade = tryVal(tryTool, "c1-wait", 1, 0.81, true);
    await tryVal(tryTool, "s1-up", 1, 0.9);
    gates.get("contrast-upgrade")?.();
    expect(await pUpgrade).toContain("comparison delta -0.09");

    await tryVal(tryTool, "s2", 2, 0.85);
    const pAdmitContrast = tryVal(tryTool, "c2-wait", 2, 0.61, true);
    await invoke(proposeTool, "p2", { tasks: [spelled(2)] });
    gates.get("contrast-admit")?.();
    expect(await pAdmitContrast).toContain("Instance state changed while contrast was running");

    await tryVal(tryTool, "s3", 3, 0.7);
    await invoke(proposeTool, "p3", { tasks: [spelled(3)] });
    const pStaleSpec = tryVal(tryTool, "s3-stale", 3, 0.82);
    await tryVal(tryTool, "s3-best", 3, 0.95);
    expect(await tryVal(tryTool, "c3-good", 3, 0.7, true)).toContain(
      "2 instances): 2 discriminated, 0 flat, 0 inverted.",
    );
    gates.get("spec-stale-best")?.();
    await pStaleSpec;
    await tryVal(tryTool, "s4", 4, 0.9);
    expect(await tryVal(tryTool, "c4-check", 4, 0.7, true)).toContain(
      "3 instances): 3 discriminated, 0 flat, 0 inverted.",
    );

    const feasibleBeforeRetire = s.of("task.feasible").length;
    const pRetireSpec = tryVal(tryTool, "s3-retire", 3, 0.83);
    await invoke(retireTool, "r3", { tasks: [`${s.request.id}-002`], reason: "retired" });
    gates.get("spec-retire")?.();
    expect(await pRetireSpec).toContain("Instance state changed while verification was running");
    expect(s.of("task.feasible")).toHaveLength(feasibleBeforeRetire);

    await tryVal(tryTool, "s5", 5, 0.91);
    const pAdmitUp = invoke(proposeTool, "p5", { tasks: [spelled(5)] });
    await tryVal(tryTool, "s5-exam-low", 5, 0.6);
    expect(await tryVal(tryTool, "c5-inv", 5, 0.8, true)).toContain("Warning: contrast beat specialist");
    gates.get("admit-upgrade")?.();
    await pAdmitUp;
    await tryVal(tryTool, "s6", 6, 0.9);
    expect(await tryVal(tryTool, "c6-check", 6, 0.7, true)).toContain(
      "3 instances): 3 discriminated, 0 flat, 0 inverted.",
    );

    await tryVal(tryTool, "s7", 7, 0.92);
    const pAdmitInf = invoke(proposeTool, "p7", { tasks: [spelled(7)] });
    await tryVal(tryTool, "s7-high", 7, 0.95);
    await tryVal(tryTool, "c7-keep", 7, 0.7, true);
    gates.get("admit-inferior")?.();
    await pAdmitInf;

    failAdmit93 = true;
    await tryVal(tryTool, "s8", 8, 0.93);
    const pAdmitFail = invoke(proposeTool, "p8", { tasks: [spelled(8)] });
    await tryVal(tryTool, "s8-high", 8, 0.95);
    await tryVal(tryTool, "c8-keep", 8, 0.7, true);
    gates.get("admit-fail")?.();
    await pAdmitFail;

    await tryVal(tryTool, "s8b", 13, 0.96);
    const pAdmitEq = invoke(proposeTool, "p8b", { tasks: [spelled(13)] });
    await tryVal(tryTool, "s8b-high", 13, 0.95);
    await tryVal(tryTool, "c8b-keep", 13, 0.7, true);
    gates.get("admit-equal")?.();
    await pAdmitEq;

    await tryVal(tryTool, "s9", 9, 0.9);
    expect(await tryVal(tryTool, "c9-verify-kept", 9, 0.7, true)).toContain(
      "7 instances): 7 discriminated, 0 flat, 0 inverted.",
    );

    await tryVal(tryTool, "s10", 10, 0.94);
    const retireCancelAbort = new AbortController();
    const pAdmitRetire = invoke(proposeTool, "p10", { tasks: [spelled(10)] }, retireCancelAbort.signal);
    const held10Id = `${s.request.id}-007`;
    const feasibleBeforeAdmitRetire = s.of("task.feasible").length;
    await invoke(retireTool, "r10", { tasks: [held10Id], reason: "retired" });
    retireCancelAbort.abort();
    gates.get("admit-retire")?.();
    const retireCancelReply = textOf(await pAdmitRetire);
    expect(retireCancelReply).toContain("no longer active before author proof completed");
    expect(retireCancelReply).not.toContain("held out");
    expect(s.of("task.feasible")).toHaveLength(feasibleBeforeAdmitRetire);

    await tryVal(tryTool, "s10b", 14, 0.97);
    const plainCancelAbort = new AbortController();
    const pAdmitCancel = invoke(proposeTool, "p10b", { tasks: [spelled(14)] }, plainCancelAbort.signal);
    const feasibleBeforeCancel = s.of("task.feasible").length;
    plainCancelAbort.abort();
    gates.get("admit-cancel")?.();
    expect(textOf(await pAdmitCancel)).toContain("verification was cancelled");
    expect(s.of("task.feasible")).toHaveLength(feasibleBeforeCancel);

    const pDraftAdmit = tryVal(tryTool, "s11-draft", 11, 0.84);
    await invoke(proposeTool, "p11", { tasks: [spelled(11)] });
    gates.get("spec-draft-admit")?.();
    expect(await pDraftAdmit).toContain("Instance state changed while verification was running");

    for (const base of [15, 16, 17, 18, 19]) await tryVal(tryTool, `sb-${String(base)}`, base, 0.98);
    const feasibleBeforeBatchAsk = s.of("task.feasible").length;
    const pBatch = invoke(proposeTool, "p-batch", {
      tasks: [spelled(15), spelled(16), spelled(17), spelled(18), spelled(19)],
    });
    const pAsk = tryVal(tryTool, "s12-ask", 12, 0.86);
    mode.ask({
      ...s.request,
      id: "x-2",
      limits: { ...s.request.limits, puts: 5 },
      wanted: 5,
      contract: { ...s.request.contract, objective: unitHigher },
    });
    for (const key of gates.keys()) {
      if (key.startsWith("admit-batch-")) gates.get(key)?.();
    }
    gates.get("spec-ask")?.();
    const batchReply = textOf(await pBatch);
    expect(batchReply).toContain("ask ended before author proof completed");
    expect(batchReply).toContain("the ask ended before admission began");
    expect(batchReply).not.toContain("drafts put to the gate");
    expect(batchReply).not.toContain("Target not yet met");
    expect(s.of("task.feasible")).toHaveLength(feasibleBeforeBatchAsk);
    expect(mode.result().held).toHaveLength(0);
    expect(await pAsk).toContain("Instance state changed while verification was running");

    await tryVal(tryTool, "retry-19-other", 20, 0.9);
    await tryVal(tryTool, "retry-19-other-c", 20, 0.5, true);
    expect(await tryVal(tryTool, "retry-19-c", 19, 0.5, true)).toContain(
      "2 instances): 2 discriminated, 0 flat, 0 inverted.",
    );
    expect(textOf(await invoke(proposeTool, "retry-19-p", { tasks: [spelled(19)] }))).toContain(
      "x-2-001: held out.",
    );

    const cancelBatchSeat = seat("write", []);
    const cbGates: (() => void)[] = [];
    const cbMode = writing(
      {
        ...cancelBatchSeat.request,
        limits: { ...cancelBatchSeat.request.limits, puts: 5 },
        wanted: 5,
        contract: { ...cancelBatchSeat.request.contract, objective: unitHigher },
        verify: async (task, a) => {
          const val = Number(asRecord(a)?.answer);
          if (task.taskId !== "try" && val === 0.91 && cbGates.length < 4) {
            await new Promise<void>((resolve) => {
              cbGates.push(resolve);
            });
          }
          return { kind: "pass", objective: val, scores: { acc: val } };
        },
      },
      undefined,
    );
    const cbTry = toolOf(cbMode, "try_answer");
    const cbPropose = toolOf(cbMode, "propose_tasks");
    for (const base of [25, 26, 27, 28, 29]) await tryVal(cbTry, `cb-${String(base)}`, base, 0.91);
    const cbAbort = new AbortController();
    const pCb = invoke(
      cbPropose,
      "cb-p",
      { tasks: [spelled(25), spelled(26), spelled(27), spelled(28), spelled(29)] },
      cbAbort.signal,
    );
    cbAbort.abort();
    for (const release of cbGates) release();
    const cbReply = textOf(await pCb);
    expect(cbReply).toContain("An instance was not taken: the session has ended.");
    expect(cbReply).toContain("4 of 5 drafts put to the gate");
    expect(cbReply).not.toContain("Draft limit reached");
    expect(cancelBatchSeat.of("task.gate")).toHaveLength(4);
    await tryVal(cbTry, "cb-29-other", 30, 0.9);
    await tryVal(cbTry, "cb-29-other-c", 30, 0.5, true);
    expect(await tryVal(cbTry, "cb-29-c", 29, 0.5, true)).toContain(
      "2 instances): 2 discriminated, 0 flat, 0 inverted.",
    );
    const retry29 = textOf(await invoke(cbPropose, "cb-p-29", { tasks: [spelled(29)] }));
    expect(retry29).toContain("x-1-005: held out.");
    expect(retry29).toContain("5 of 5 drafts put to the gate");
  });

  it("excludes retired, cross-draft planted, failed, inconclusive, and cancelled contrasts from the active tally", async () => {
    const s = seat("write", []);
    let modeKind: "pass" | "fail" | "faulty" | "non-result" = "pass";
    let calls = 0;
    const mode = writing(
      {
        ...s.request,
        limits: { ...s.request.limits, puts: 16 },
        wanted: 12,
        contract: { ...s.request.contract, objective: unitHigher },
        verify: async (_t, a) => {
          calls += 1;
          if (modeKind === "fail") return { kind: "fail", blocking: ["check-product"] };
          if (modeKind === "faulty") return { kind: "faulty", check: "check-product", reason: "crash" };
          if (modeKind === "non-result") return { kind: "non-result", reason: "sandbox down" };
          const val = Number(asRecord(a)?.answer);
          return { kind: "pass", objective: val, scores: { acc: val } };
        },
      },
      undefined,
    );
    const tryTool = toolOf(mode, "try_answer");
    const proposeTool = toolOf(mode, "propose_tasks");
    const retireTool = toolOf(mode, "retire_tasks");

    await tryVal(tryTool, "s1", 1, 0.8);
    await tryVal(tryTool, "s2", 2, 0.8);
    await invoke(proposeTool, "p12", { tasks: [spelled(1), spelled(2)] });
    await tryVal(tryTool, "c1-flat", 1, 0.805, true);
    expect(await tryVal(tryTool, "c2-disc", 2, 0.6, true)).toContain(
      "2 instances): 1 discriminated, 1 flat, 0 inverted.",
    );

    modeKind = "fail";
    expect(await tryVal(tryTool, "c1-fail", 1, 0.2, true)).toContain("Contrast answer did not pass validity");
    modeKind = "faulty";
    const faultyReply = await tryVal(tryTool, "c1-faulty", 1, 0.2, true);
    expect(faultyReply).toContain("Contrast verification was inconclusive");
    expect(faultyReply).not.toContain("did not pass validity");
    modeKind = "non-result";
    const nonResReply = await tryVal(tryTool, "c1-nonres", 1, 0.2, true);
    expect(nonResReply).toContain("Contrast verification was inconclusive");
    expect(nonResReply).not.toContain("did not pass validity");

    modeKind = "pass";
    await tryVal(tryTool, "s3", 3, 0.9);
    expect(await tryVal(tryTool, "c3-retain", 3, 0.7, true)).toContain(
      "3 instances): 2 discriminated, 1 flat, 0 inverted.",
    );

    await tryVal(tryTool, "s1-up", 1, 0.95);
    await tryVal(tryTool, "s4", 4, 0.9);
    expect(await tryVal(tryTool, "c4-after-up", 4, 0.7, true)).toContain(
      "3 instances): 3 discriminated, 0 flat, 0 inverted.",
    );

    await invoke(retireTool, "r2", { tasks: [`${s.request.id}-002`], reason: "saturated" });
    await tryVal(tryTool, "s5", 5, 0.9);
    expect(await tryVal(tryTool, "c5-after-retire", 5, 0.7, true)).toContain(
      "3 instances): 3 discriminated, 0 flat, 0 inverted.",
    );
    await tryVal(tryTool, "s2-reenter", 2, 0.9);
    const retiredReentry = await tryVal(tryTool, "c2-reenter", 2, 0.5, true);
    expect(retiredReentry).toContain("inactive or gate-refused draft not tallied");
    expect(retiredReentry).toContain("3 instances): 3 discriminated, 0 flat, 0 inverted.");

    const callsBeforeMalformed = calls;
    expect(
      textOf(await invoke(tryTool, "c-bad-fmt", { ...spelled(3), answer: { wrong: 1 }, contrast: true })),
    ).toContain("does not follow the answer format");
    expect(calls).toBe(callsBeforeMalformed);

    mode.ask({ ...s.request, id: "x-2", contract: { ...s.request.contract, objective: unitHigher } });
    const wakeContrast = await tryVal(tryTool, "cw-after-ask", 1, 0.6, true);
    expect(wakeContrast).toContain("Contrast vs specialist: comparison delta -0.35");
    expect(wakeContrast).not.toContain("Ask contrasts");

    const plantSeat = seat("write", []);
    const plantMode = writing(
      {
        ...plantSeat.request,
        contract: { ...plantSeat.request.contract, objective: unitHigher },
        verify: async (_t, a) => ({ kind: "pass", objective: Number(asRecord(a)?.answer) }),
      },
      undefined,
    );
    const plantTry = toolOf(plantMode, "try_answer");
    const draftA = { ...spelled(21), public_input: { base: 21, carried: { answer: "0.9", unit: "N" } } };
    await invoke(plantTry, "pa-s", { ...draftA, answer: { answer: "0.8", unit: "N" } });
    await invoke(plantTry, "pa-c", { ...draftA, answer: { answer: "0.6", unit: "N" }, contrast: true });
    await tryVal(plantTry, "pb-s", 22, 0.9);
    const afterPlantB = await tryVal(plantTry, "pb-c", 22, 0.5, true);
    expect(afterPlantB).toContain("Contrast vs specialist: comparison delta -0.4");
    expect(afterPlantB).not.toContain("Ask contrasts");

    const cancelSeat = seat("write", []);
    let abortActive: AbortController | null = null;
    const cancelMode = writing(
      {
        ...cancelSeat.request,
        contract: { ...cancelSeat.request.contract, objective: unitHigher },
        verify: async (_t, a) => {
          abortActive?.abort();
          abortActive = null;
          const val = Number(asRecord(a)?.answer);
          return { kind: "pass", objective: val, scores: { acc: val } };
        },
      },
      undefined,
    );
    const cancelTry = toolOf(cancelMode, "try_answer");
    const cancelPropose = toolOf(cancelMode, "propose_tasks");
    await tryVal(cancelTry, "cs-a", 1, 0.7);
    await invoke(cancelPropose, "cp-a", { tasks: [spelled(1)] });
    const heldCancelVer = cancelMode.result().held[0];
    await tryVal(cancelTry, "cs-b", 2, 0.9);
    await tryVal(cancelTry, "cs-c", 3, 0.9);
    await tryVal(cancelTry, "cc-a", 1, 0.5, true);
    const specAbort = new AbortController();
    abortActive = specAbort;
    expect(
      textOf(
        await invoke(
          cancelTry,
          "cs-a-abort",
          { ...spelled(1), answer: { answer: "0.95", unit: "N" } },
          specAbort.signal,
        ),
      ),
    ).toBe("Verification was cancelled before checks completed (no proof recorded).");
    if (heldCancelVer !== undefined) {
      expect(poolOf(read(cancelSeat.log)).bests.get(heldCancelVer)).toBe(0.7);
    }
    const contrastAbort = new AbortController();
    abortActive = contrastAbort;
    const abortedReply = textOf(
      await invoke(
        cancelTry,
        "cc-b",
        { ...spelled(2), answer: { answer: "0.5", unit: "N" }, contrast: true },
        contrastAbort.signal,
      ),
    );
    expect(abortedReply).toBe(
      "Verification was cancelled before contrast completed (specialist proof unchanged).",
    );
    expect(abortedReply).not.toContain("Every applicable check passed");
    expect(abortedReply).not.toContain("By the objective");
    expect(await tryVal(cancelTry, "cc-c", 3, 0.5, true)).toContain(
      "2 instances): 2 discriminated, 0 flat, 0 inverted.",
    );
  });

  it("gates contrast availability and prompt wording across unmeasured, judge-only, and mixed contracts", async () => {
    const judgeOnly: Objective = {
      quantity: "clarity",
      direction: "higher",
      scale: "unit",
      items: [
        {
          id: "clarity",
          weight: 1,
          kind: "judge",
          criterion: "The explanation states every assumption clearly.",
        },
      ],
    };
    const mixed: Objective = {
      quantity: "combined quality",
      direction: "higher",
      scale: "unit",
      items: [
        { id: "acc", weight: 0.7, kind: "code" },
        {
          id: "clarity",
          weight: 0.3,
          kind: "judge",
          criterion: "The explanation states every assumption clearly.",
        },
      ],
    };
    expect(systemPrompt(undefined)).not.toContain("contrast: true");
    expect(systemPrompt(judgeOnly)).not.toContain("contrast: true");
    expect(systemPrompt(mixed)).toContain("contrast: true");
    expect(systemPrompt(unitHigher)).toContain("contrast: true");

    for (const [label, objective] of [
      ["unmeasured", undefined],
      ["judge-only", judgeOnly],
    ] as const) {
      let skippedCalls = 0;
      const skippedSeat = seat("write", []);
      const { objective: _omitted, ...baseContract } = skippedSeat.request.contract;
      const skippedMode = writing(
        {
          ...skippedSeat.request,
          contract: objective === undefined ? baseContract : { ...baseContract, objective },
          verify: async () => {
            skippedCalls += 1;
            return { kind: "pass" };
          },
        },
        undefined,
      );
      expect(await tryVal(toolOf(skippedMode, "try_answer"), `skip-${label}`, 1, 49, true)).toContain(
        "Contrast mode applies only to code objectives",
      );
      expect(skippedCalls).toBe(0);
      expect(skippedSeat.of("task.feasible")).toHaveLength(0);
    }

    const mixedSeat = seat("write", []);
    const mixedMode = writing(
      {
        ...mixedSeat.request,
        contract: { ...mixedSeat.request.contract, objective: mixed },
        verify: async (_t, a) => {
          const score = Number(asRecord(a)?.answer);
          return { kind: "pass", objective: score, scores: { acc: score } };
        },
      },
      undefined,
    );
    const mixedTry = toolOf(mixedMode, "try_answer");
    await tryVal(mixedTry, "ms1", 1, 0.85);
    expect(await tryVal(mixedTry, "mc1", 1, 0.7, true)).toContain("comparison delta -0.15");
    expect(mixedSeat.of("task.feasible")).toHaveLength(0);
  });
});
