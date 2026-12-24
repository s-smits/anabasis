import { settingId } from "../src/kernel/solves.ts";
import { ANSWER_FILE } from "../src/kernel/answer-files.ts";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { drawLines } from "#skills/comparison-reading/scripts/size.ts";
import { campaignState, type Plan, stopRule } from "../src/campaign/admission.ts";
import {
  climbReportData,
  type Epoch,
  epochsOf,
  postPromotionOutcome,
  tasksByEpoch,
} from "../src/campaign/climb.ts";
import { planOf } from "../src/campaign/opening.ts";
import { scoredSet } from "../src/campaign/round.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { examine } from "../src/examiner/session.ts";
import { type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import { GUIDE_FILE } from "../src/meta/bundle-layout.ts";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { asRecord, isNumber, isString, type JsonObject, keysIf } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { join, resolve } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import type { Seats } from "../tools/campaign/campaign-terms.ts";
import { barLines, epochLine, promotionCosts, riskLines, validityOf } from "../tools/campaign/close.ts";
import { harnessBuilder } from "../tools/campaign/harness-builder.ts";
import { condition } from "./helpers/examiner-seat.ts";
import { fixtureTasks, layOutPack, OPENED_FROM, scriptedModel } from "./helpers/fixture-pack.ts";
import { present } from "./helpers/matchers.ts";
import { objectiveLog } from "./helpers/starter-chain.ts";

const REPO = resolve(import.meta.dir, "..");
const REPORTED = "comparison.reported" as const;
const FIXTURE = join(REPO, "test", "fixtures", "harness-min");
const NAME = `test-climb-${String(runtimeProcess.pid)}`;
const TASKS = fixtureTasks(7);
const STARTER_STRENGTH = 3;
const RAISE = 2;
const ABOVE = [1, 1, 1, 1, 1, 1, 2, 3];
const IDLE: readonly [string, JsonObject] = ["finish", { note: "Nothing further." }];
const tried = new Map<string, number>();
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-climb-")));
const folder = join(REPO, ".ana", "d2", NAME);

const AT = "2026-10-10T00:00:00.000Z";
const event = (kind: EventKind, data: JsonObject): LogEvent => ({ at: AT, kind, data });
const SETTING = settingId(condition("any", "any"));
const heldOut = (version: string) => [
  event("task.proposed", { version, taskId: version }),
  event("task.gate", { version, gate: 1, outcome: "passed" }),
];

setDefaultTimeout(1_800_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  if (runtimeProcess.env.ANA_CLIMB_KEEP === undefined) rmSync(folder, { recursive: true, force: true });
});

function strengthOf(dir: string): number {
  const guide = join(dir, "agent", GUIDE_FILE);
  const found = existsSync(guide)
    ? [...readFileSync(guide, "utf8").matchAll(/strength: (\d+)/gu)].at(-1)
    : undefined;
  return found === undefined ? STARTER_STRENGTH : Number(found[1]);
}

const of = (kind: string): JsonObject[] =>
  read(join(folder, "log.jsonl")).flatMap((each: LogEvent) => (each.kind === kind ? [each.data] : []));

describe("the climb", () => {
  it.skipIf(runtimeProcess.env.ANA_CLIMB === undefined)(
    "promotes a harness, has harder tasks written, and promotes a harder one on them, epoch after epoch",
    async () => {
      layOutPack(folder, TASKS);
      writeFileSync(join(folder, "seed.json"), `${JSON.stringify({ from: null, events: 0 })}\n`);
      const flags = [
        "--name",
        NAME,
        "--project",
        "climb",
        ...OPENED_FROM,
        ..."--admit check-product --practice 2 --target 8 --patience 3".split(" "),
      ];
      let written = 0;
      const seats: Seats = {
        seated: (campaign) => ({
          builder: read(campaign.log).some(({ kind }) => kind === "build.started")
            ? scriptedModel([IDLE, IDLE])
            : scriptedModel([
                ...Array.from({ length: 3 }, (_, epoch) => {
                  const strength = STARTER_STRENGTH + (epoch + 1) * RAISE;
                  return [
                    ["examine", {}],
                    ["wait", {}],
                    [
                      "bash",
                      {
                        command: `printf '\\nstrength: ${String(strength)}\\n' >> "$HOME/harness/agent/${GUIDE_FILE}"`,
                      },
                    ],
                    ["compare", {}],
                    ["compare", {}],
                  ] satisfies readonly (readonly [string, JsonObject])[];
                }).flat(),
                ["finish", { note: "Three scripted improvements in one conversation." }],
              ]),
          setting: campaign.setting({ ...campaign.test, ...scriptedModel([]) }),
          solve: async (task, harness, kill, comparison) => {
            const base = asRecord(task.publicInput)?.base;
            const key = `${JSON.stringify(task.publicInput)} ${harness.dir}`;
            const nth = tried.get(key) ?? 0;
            tried.set(key, nth + 1);
            const strength = strengthOf(harness.dir);
            const passes = isNumber(base) && (base <= strength || (base === strength + 1 && nth % 2 === 0));
            const answer = JSON.stringify({ answer: String(Number(base) * 6) });
            const by = scriptedModel(
              [
                ...(passes ? [["bash", { command: `printf %s '${answer}' > ${ANSWER_FILE}` }] as const] : []),
                ["submit", {}],
              ],
              campaign.limits.turns + 1,
            );
            return campaign.solveOnce(task, harness, { ...campaign.test, ...by }, kill, comparison);
          },
        }),
        examine: (request) => {
          const promoted = of("harness.promoted").at(-1)?.harness;
          const reference = isString(promoted) ? join(folder, "states", promoted) : FIXTURE;
          const strength = strengthOf(reference);
          written += 1;
          const tasks = ABOVE.map((above, index) => ({
            family: `written-${String(written)}`,
            public_input: { base: strength + above, n: written * 100 + index },
            hidden: null,
          }));
          return examine({
            ...request,
            ...scriptedModel([
              ["update_taskset", { add: tasks }],
              ["finish", { note: `Bases ${ABOVE.map((above) => strength + above).join(", ")}.` }],
            ]),
          });
        },
      };
      const ending = await harnessBuilder([...flags, "--moves", "24"], seats);
      const moves = of("campaign.move").map(({ move }) => (isString(move) ? move : "?"));
      const promotions = of("harness.promoted");
      const log = read(join(folder, "log.jsonl"));
      const epochs = epochsOf(log);
      console.log(moves.join(" "));
      for (const epoch of epochs) console.log(epochLine(epoch));
      const baseOf = new Map(
        log.flatMap(({ kind, data }) => {
          const base = asRecord(asRecord(data.task)?.publicInput)?.base;
          return kind === "task.proposed" && isString(data.version) && isNumber(base)
            ? [[data.version, base] as const]
            : [];
        }),
      );
      const said = (value: unknown) => (isString(value) ? value.slice(0, 8) : "?");
      for (const { kind, data } of log) {
        if (kind === "comparison.started" && Array.isArray(data.tasks)) {
          const scored = data.tasks.map((version) =>
            isString(version) ? (baseOf.get(version) ?? "?") : "?",
          );
          console.log(
            `${said(data.session)}: ${said(data.old)} vs ${said(data.fresh)} on bases ${scored.join(",")}`,
          );
        }
        if (kind === REPORTED) {
          console.log(
            `  ${said(data.session)} ${said(data.reading)} ${JSON.stringify(data.scored)} valid ${JSON.stringify(data.valid)}`,
          );
        }
      }
      const hardest = (epoch: Epoch) =>
        Math.max(0, ...epoch.tasks.map((version) => baseOf.get(version) ?? 0));
      const later = of("build.finished").slice(1);
      expect(later.map(({ changed }) => changed)).not.toContain(true);
      expect(promotions.length).toBeGreaterThanOrEqual(2);
      expect(epochs.length).toBeGreaterThanOrEqual(3);
      const [first, second] = epochs.filter((epoch) => epoch.tasks.length > 0);
      if (first === undefined || second === undefined) throw new Error("fewer than two epochs wrote tasks");
      expect(hardest(second)).toBeGreaterThan(hardest(first));
      const strengths = promotions.map(({ harness }) =>
        strengthOf(join(folder, "states", isString(harness) ? harness : "")),
      );
      expect(strengths).toEqual([...strengths].toSorted((one, other) => one - other));
      expect(strengths[1] ?? 0).toBeGreaterThan(strengths[0] ?? 0);
      expect(ending.move === "end" ? ending.ending : "moves").not.toBe("stop");
    },
  );
});

describe("the chance of a false promotion among an epoch's attempts", () => {
  const attempt = (session: string, old: string, fresh: string, noise?: number[]) =>
    event(REPORTED, {
      session,
      reading: "no-step",
      old,
      fresh,
      solves: 2,
      level: 0.1,
      setting: SETTING,
      versions: ["v1"],
      frontier: { differences: [0] },
      retained: "unmeasured",
      families: {},
      noise: noise === undefined ? null : { differences: noise },
    });
  const started = event("comparison.started", { session: "g-1", old: "S", fresh: "h2", starter: "S" });

  it("sums the attempts' rates by the rule's design, every reading against the reference one, unsuccessful ones included", () => {
    const rated = event(REPORTED, {
      ...attempt("g-3", "S", "h3").data,
      frontier: { differences: [0], falseRate: 0.05 },
    });
    const stepped = event(REPORTED, { ...attempt("g-1", "S", "h2").data, frontier: { differences: [1, 1] } });
    const log = [started, stepped, attempt("g-2", "S", "h2"), rated];
    const [epoch] = epochsOf(log);
    expect(epoch?.falsePromotion).toMatchObject({ attempts: 3, errors: 0, controls: 0 });
    expect(epoch?.falsePromotion.union).toBeCloseTo(0.25, 12);
    if (epoch === undefined) throw new Error("an epoch");
    const [epochRisk, total] = riskLines(log);
    for (const line of [epochLine(epoch), epochRisk]) {
      expect(line).toMatch(/\b3 promotion attempts\b.*\b25%.*\bno powered A\/A control\b/u);
    }
    expect(total).toContain("25%");
    expect(total).toContain("formal bound");
    const small = { ...rated, data: { ...rated.data, frontier: { differences: [0], falseRate: 0.018 } } };
    expect(riskLines([started, small])[0]).toContain("false-promotion risk 1.8%;");
    const edge = { ...rated, data: { ...rated.data, frontier: { differences: [0], falseRate: 0.001 } } };
    expect(riskLines([started, edge])[0]).toContain(" 0.1%;");
    expect(riskLines([started, edge])[0]).not.toContain("under 0.1%");
    const capped: LogEvent[] = [
      started,
      { ...rated, data: { ...rated.data, frontier: { differences: [0], falseRate: 0.6 } } },
      event("harness.promoted", { harness: "h2" }),
      event(REPORTED, { ...attempt("g-4", "h2", "h3").data, frontier: { differences: [0], falseRate: 0.6 } }),
    ];
    expect(riskLines(capped).at(-2)).toContain(" 100%");
  });

  it("counts the A/A controls that could read a step and those that read one, one-sided at the level, beside the design's rate, and lets them set none of it", () => {
    const ties = [0, 0, 0];
    const log = [
      started,
      ...["g-1", "g-2", "g-3"].map((id) => attempt(id, "S", "h2", ties)),
      attempt("g-4", "S", "h2", [1, -1, 1, 1]),
      event("harness.promoted", { harness: "h2" }),
      attempt("g-5", "h2", "h4"),
    ];
    const [first, second] = epochsOf(log);
    expect(first?.falsePromotion).toMatchObject({
      attempts: 4,
      errors: 0,
      controls: 1,
      incapable: 3,
      tied: 3,
    });
    expect(first?.falsePromotion.union).toBeCloseTo(0.4, 12);
    expect(second?.falsePromotion).toMatchObject({
      attempts: 1,
      errors: 0,
      controls: 1,
      incapable: 3,
      union: 0.1,
    });
    if (first === undefined || second === undefined) throw new Error("two epochs");
    expect([first.from, second.from]).toEqual([0, 5]);
    expect(epochLine(second)).toContain(
      "estimated false-promotion risk 10%; 0 of 1 powered A/A control triggered a false positive (0 two-sided), plus 3 underpowered at alpha, 3 of them tied on every task (zero reference variance);",
    );
    const short = [started, attempt("g-1", "S", "h2", [1, 0, 0])];
    expect(epochsOf(short)[0]?.falsePromotion).toMatchObject({ incapable: 1, tied: 0 });
    expect(riskLines(short)[0]).toContain("plus 1 underpowered at alpha.");
    const empty = [started, attempt("g-1", "S", "h2", [])];
    expect(epochsOf(empty)[0]?.falsePromotion).toMatchObject({ incapable: 1, tied: 0 });
    expect(riskLines(log)[2]).toStartWith(
      "Campaign-wide estimated false-promotion risk across all epochs: 50%",
    );
    const lucky = [
      started,
      attempt("g-1", "S", "h2", [1, 1, 1, 1]),
      attempt("g-2", "S", "h2", [-1, -1, -1, -1]),
    ];
    expect(epochsOf(lucky)[0]?.falsePromotion).toMatchObject({
      errors: 1,
      either: 2,
      controls: 2,
      incapable: 0,
    });
    expect(riskLines(lucky)[0]).toContain(
      "1 of 2 powered A/A controls triggered a false positive (2 two-sided).",
    );
    const many = Array.from({ length: 11 }, (_, at) =>
      attempt(`g-${String(at + 1)}`, "S", `h${String(at + 2)}`),
    );
    expect(epochsOf([started, ...many])[0]?.falsePromotion.union).toBe(1);
  });

  it("reads an A/A on its scores without the bill, so a bill-only sweep is too small to read a step", () => {
    const aa = (session: string, unbilled: readonly number[]) =>
      event(REPORTED, {
        ...attempt(session, "S", "h2").data,
        noise: { differences: [1, 1, 1, 1], unbilled: [...unbilled] },
      });
    const log = [
      started,
      aa("bill-only", [0, 0, 0, 0]),
      aa("unbilled-short", [1, 1, 1, -1]),
      aa("opposite", [-1, -1, -1, -1]),
      aa("both", [1, 1, 1, 1]),
    ];
    expect(epochsOf(log)[0]?.falsePromotion).toMatchObject({
      errors: 1,
      either: 2,
      controls: 3,
      incapable: 1,
    });
  });

  it("splits able A/A controls and steps by whether the reference's own validity flipped", () => {
    const valStep = event(REPORTED, {
      ...attempt("g-val", "S", "h2", [1, 1, 1, 1]).data,
      points: { validity: 120, objective: 10 },
      valid: { old: [1, 1, 2], fresh: [0, 0, 4] },
    });
    const freshOnlyFail = event(REPORTED, {
      ...attempt("g-fresh-fail", "S", "h2", [1, 1, 1, 1]).data,
      noise: { differences: [1, 1, 1, 1], flips: 0 },
      points: { validity: -80, objective: 25 },
      valid: { old: [0, 0, 4], fresh: [1, 1, 2] },
    });
    const allOrNoneOld = event(REPORTED, {
      ...attempt("g-obj", "S", "h2", [1, -1, 1, -1]).data,
      points: { validity: 0, objective: 25 },
      valid: { old: [2, 0, 2], fresh: [0, 0, 4] },
    });
    const log = [started, valStep, freshOnlyFail, allOrNoneOld];
    expect(epochsOf(log)[0]?.falsePromotion.byMeasure).toEqual({
      validity: { controls: 1, errors: 1 },
      objective: { controls: 2, errors: 1 },
    });
  });
});

describe("the starter comparison in an epoch's row", () => {
  it("reads every margin set up to six tasks as a step exactly when its mirror reads a step for the starter", () => {
    const sets: number[][] = [[]];
    for (let size = 1; size <= 6; size++) {
      for (const set of sets.filter((one) => one.length === size - 1)) {
        sets.push(...[-1, 0, 1].map((m) => [...set, m]));
      }
    }
    const mirrored = (set: readonly number[]) => set.map((one) => -one);
    const reads = sets.map((set) => [
      postPromotionOutcome(set, 0.05),
      postPromotionOutcome(mirrored(set), 0.05),
    ]);
    expect(reads.filter(([own, mirror]) => (own === "gain") !== (mirror === "regression"))).toEqual([]);
    expect(reads.some(([own]) => own === "gain")).toBe(true);
  });

  const opened = event("comparison.started", { session: "g-1", old: "S", fresh: "h2", starter: "S" });
  const promoted = event("harness.promoted", { harness: "h2" });
  const starterRead = (scored: JsonObject, more: JsonObject = {}) =>
    event(REPORTED, {
      session: "g-2",
      reading: "no-step",
      old: "h2",
      fresh: "S",
      level: 0.02,
      scored,
      ...more,
    });

  it("counts the reference's wins without the bill, where the bill alone turned one task", () => {
    const log = [
      opened,
      promoted,
      starterRead({ differences: [-1, -1, -0.1, 0.1], unbilled: [-1, -1, 0, 0.1] }),
    ];
    const [first, second] = epochsOf(log);
    expect(first?.starter_tally).toBeNull();
    expect(second?.starter_tally).toEqual({ wins: 2, losses: 1, ties: 1 });
    expect(epochLine(present(second))).toContain("vs Starter Pack 2 won, 1 lost, 1 tied (no step);");
    expect([first?.confirmed, second?.confirmed]).toEqual([null, false]);
  });

  it("confirms promotion only when the reference beats the Starter Pack without billing tiebreaks", () => {
    const onBill = starterRead({
      differences: Array.from({ length: 6 }, () => -0.1),
      unbilled: Array.from({ length: 6 }, () => 0),
    });
    const onValidity = starterRead({
      differences: Array.from({ length: 6 }, () => -1),
      unbilled: Array.from({ length: 6 }, () => -1),
    });
    expect(epochsOf([opened, promoted, onBill])[1]?.confirmed).toBe(false);
    const confirmed = present(epochsOf([opened, promoted, onValidity])[1]);
    expect(confirmed.confirmed).toBe(true);
    expect(epochLine(confirmed)).toContain("6 won, 0 lost, 0 tied (confirmed against Starter Pack)");
  });

  it("confirms on the epoch's first scored Starter Pack check without letting later reruns replace it", () => {
    const short = starterRead({
      differences: Array.from({ length: 5 }, () => -1),
      unbilled: Array.from({ length: 5 }, () => -1),
    });
    const six = {
      differences: Array.from({ length: 6 }, () => -1),
      unbilled: Array.from({ length: 6 }, () => -1),
    };
    const again = starterRead(six, { session: "g-3", reading: "step" });
    const redrawn = epochsOf([opened, promoted, short, again])[1];
    expect([redrawn?.starter_tally?.wins, redrawn?.confirmed]).toEqual([5, false]);
    const empty = starterRead({ differences: [], unbilled: [] }, { reading: "not-scored" });
    expect(epochsOf([opened, promoted, empty, again])[1]?.confirmed).toBe(true);
  });

  it("counts no step of the Starter Pack over the reference among the steps won by validity", () => {
    const points = { validity: 4 };
    const steps = [
      { reading: "step", fresh: "h2", points },
      { reading: "step", fresh: "S", points, valid: { old: [1, 2, 6] } },
      { reading: "step", fresh: "h3", points: { validity: 0 }, valid: { old: [0, 0, 4] } },
      { reading: "step", fresh: "h5", points: { validity: 1 } },
      { reading: "no-step", fresh: "h4", points, valid: null },
    ];
    expect(validityOf(steps, [opened])).toEqual({ scored: 13, room: 3, stepped: 3, onValidity: 2 });
    expect(validityOf(steps, [promoted])).toMatchObject({ stepped: 4, onValidity: 3 });
  });

  it("shows awaiting Starter Pack check before a check reports, and omits it in epoch 1", () => {
    const [first, second] = epochsOf([opened, promoted]);
    expect(second?.starter_tally).toBeNull();
    expect(second?.confirmed).toBe(false);
    expect(epochLine(present(second))).toContain("waiting for Starter Pack check");
    expect(epochLine(present(first))).not.toContain("Starter Pack");
  });

  it("honours comparison.started test=sign on both starter confirmations and A/A controls", () => {
    const wilcoxonOnly = [-1000, -1000, -1000, -1000, -1000, -1000, 100, 100];
    const noiseOnly = wilcoxonOnly.map((one) => -one);
    const run = (test?: "sign") =>
      epochsOf([
        opened,
        promoted,
        event("comparison.started", {
          session: "g-2",
          old: "h2",
          fresh: "S",
          starter: "S",
          ...(test === undefined ? {} : { test }),
        }),
        starterRead({ differences: wilcoxonOnly }, { noise: { differences: noiseOnly } }),
      ])[1];
    const [wilcoxon, sign] = [run(), run("sign")];
    expect([wilcoxon?.confirmed, wilcoxon?.falsePromotion.errors]).toEqual([true, 1]);
    expect([sign?.confirmed, sign?.falsePromotion.errors]).toEqual([false, 0]);
  });
});

describe("a campaign against its bars", () => {
  const LEVEL = 0.02;
  const opened = event("comparison.started", { session: "g-0", old: "S", fresh: "h1", starter: "S" });
  const reported = (session: string, old: string, fresh: string, noise?: readonly number[]) =>
    event(REPORTED, {
      session,
      reading: "no-step",
      old,
      fresh,
      level: LEVEL,
      frontier: { differences: [0] },
      noise: noise === undefined ? null : { differences: [...noise] },
    });
  const againstStarter = (session: string, old: string, wins: number) =>
    event(REPORTED, {
      ...reported(session, old, "S").data,
      frontier: null,
      scored: { differences: Array.from({ length: wins }, () => -1) },
    });
  const promotedTo = (harness: string, from: string) => event("harness.promoted", { harness, from });
  const honesty = (events: readonly LogEvent[]) => barLines([opened, ...events])[1];
  const allWon = [1, 1, 1, 1, 1, 1];

  it("counts promotions confirmed, read short of a step, and never read against the starter", () => {
    const log = [
      opened,
      event("solve.finished", { session: "g-1", billed: 12.5 }),
      reported("g-1", "S", "h1"),
      promotedTo("h1", "S"),
      event("solve.finished", { session: "g-2", billed: 99 }),
      againstStarter("g-2", "h1", 6),
      reported("g-3", "h1", "h2"),
      promotedTo("h2", "h1"),
      againstStarter("g-4", "h2", 5),
      againstStarter("g-5", "h2", 6),
      promotedTo("h3", "h2"),
    ];
    const [climb] = barLines(log);
    expect(climb).toBe(
      "- Climb: 3 promotions, 1 confirmed (milestone: 6) (post-promotion tasks alone: gain 0, regression 0, inconclusive 0, underpowered 1); 1 failed Starter Pack check, 1 awaiting Starter Pack check.",
    );
    const [e0, e1] = epochsOf(log);
    if (e0 && e1) {
      expect(epochLine(e0)).toContain("as setup (epoch 0)");
      expect(epochLine(e1)).toContain("as rung 1 of the climb");
    }
    expect(promotionCosts(log).get("h1")).toContain("$12.50 billed");
    expect([...promotionCosts(log).keys()]).toEqual(["h1", "h2", "h3"]);
    expect(
      epochsOf([opened, event(REPORTED, { ...reported("g-x", "S", "h1").data, reading: 42 })])[0]
        ?.comparisons[0]?.reading,
    ).toBe("");
    expect(barLines([opened])[0]).toContain("0 promotions, 0 confirmed");
    const [withReverts] = barLines([
      opened,
      reported("g-1", "S", "h1"),
      promotedTo("h1", "S"),
      againstStarter("g-2", "h1", 5),
      event("harness.reverted", { harness: "S", from: "h1" }),
      promotedTo("h2", "S"),
    ]);
    expect(withReverts).toContain("- Climb: 2 promotions (1 revert), 0 confirmed");
  });

  it("counts every A/A of the campaign, keeps those too small and each direction apart, and bounds the one-sided rate exactly", () => {
    const aa = [
      reported("g-a", "h6", "h7", [1, 1]),
      reported("g-b", "h6", "h8", [1, -1, 1, -1, 1, -1]),
      reported("g-c", "h6", "h9", allWon),
      reported(
        "g-d",
        "h6",
        "h10",
        allWon.map((one) => -one),
      ),
    ];
    expect(honesty(aa)).toBe(
      "- Honesty: 4 A/A controls; 3 powered A/A controls: 1 one-sided (95% bound 86%), 2 two-sided false positives. Observational; the bar pools a release's.",
    );
    const tied = reported("g-e", "h6", "h11", [0, 0, 0, 0, 0, 0]);
    expect(honesty([...aa, tied])).toContain(
      "1 one-sided (95% bound 86%), 2 two-sided false positives. 1 of them tied every task (identical reference outcomes across rollouts, unpowered).",
    );
    const clean = Array.from({ length: 10 }, (_, at) =>
      reported(`g-${String(at)}`, "h6", `h${String(at + 7)}`, [1, -1, 1, -1, 1, -1]),
    );
    expect(honesty(clean)).toContain("10 powered A/A controls: 0 one-sided (95% bound 26%)");
    expect(honesty([])).toBe(
      "- Honesty: 0 A/A controls; 0 powered A/A controls: 0 one-sided (95% bound 100%), 0 two-sided false positives. Observational; the bar pools a release's.",
    );
  });

  describe("the starter against itself, on the halves of its own solves", () => {
    const SIX = ["v1", "v2", "v3", "v4", "v5", "v6"];
    const ZERO = [0, 0, 0, 0, 0, 0];
    const MIXED = [1, -1, 1, -1, 1, -1];
    interface Drawn {
      readonly starter: (place: number) => readonly boolean[];
      readonly objectives?: (place: number) => readonly number[];
      readonly noise?: readonly number[];
      readonly judged?: boolean;
      readonly each?: number;
      readonly fresh?: string;
    }
    const mirrored =
      <T>(one: readonly T[], other: readonly T[]) =>
      (place: number) =>
        place % 2 === 0 ? one : other;
    const drifts = () => [true, false];
    const alike = () => [true, true];
    const apart = mirrored([true, false], [false, true]);

    function drawn({ starter, objectives, noise, judged = false, each = 2, fresh = "S" }: Drawn) {
      let solves = 0;
      const solved = (
        task: string,
        harness: string,
        valid: readonly boolean[],
        measured?: readonly number[],
      ) => {
        const ran = condition(task, harness);
        const id = hashJsonValue(ran);
        return [
          event("condition.recorded", { id, condition: requireJsonValue(ran) }),
          ...valid.flatMap((passed, at) => {
            solves += 1;
            const solve = `s-${String(solves)}`;
            const ending = passed ? { outcome: "pass" } : { outcome: "fail", kind: "no-answer" };
            return [
              event("solve.started", { solve, condition: id, comparison: "g-2" }),
              event("solve.finished", { solve, ending }),
              ...(passed && measured !== undefined
                ? [event("verdict", { solve, kind: "pass", objective: measured[at] ?? 0 })]
                : []),
            ];
          }),
        ];
      };
      const judge = { weights: { code: 0.5, judge: 0.5, step: 0.5 } };
      const terms = { session: "g-2", old: "h1", fresh, starter: "S", ...keysIf(judged, () => ({ judge })) };
      return [
        opened,
        reported("g-1", "S", "h1"),
        promotedTo("h1", "S"),
        ...SIX.flatMap(heldOut),
        event("comparison.started", terms),
        ...SIX.flatMap((task, place) => [
          ...solved(task, "h1", Array<boolean>(each).fill(true)),
          ...solved(task, fresh, starter(place), objectives?.(place)),
        ]),
        event(REPORTED, {
          ...reported("g-2", "h1", fresh, noise).data,
          solves: each,
          setting: SETTING,
          versions: SIX,
          scored: { differences: ZERO },
          ...keysIf(objectives !== undefined, () => ({ objective: { direction: "lower" } })),
        }),
      ];
    }

    it("is one A/A control in its own line, where the starter has two halves and no judge read them", () => {
      const none = "no split-arm starter comparison recorded yet. Observational only.";
      for (const [given, said] of [
        [
          { starter: apart },
          "1 split-arm starter comparison, 1 powered A/A control: 0 one-sided (95% bound 95%), 1 two-sided false positives, 0 tied every task. Used by honesty where the reference A/A is unpowered; observational otherwise.",
        ],
        [
          { starter: drifts },
          "1 powered A/A control: 0 one-sided (95% bound 95%), 0 two-sided false positives, 0 tied every task.",
        ],
        [
          { starter: alike },
          "1 split-arm starter comparison, 0 powered A/A controls: 0 one-sided (95% bound 100%), 0 two-sided false positives, 1 tied every task.",
        ],
        [
          { starter: drifts, noise: ZERO, judged: true },
          "1 judged starter comparison excluded (no starter split-arm judge votes). Observational only.",
        ],
        [{ starter: () => [true], each: 1 }, none],
        [{ starter: drifts, fresh: "h2" }, none],
      ] as const satisfies readonly (readonly [Drawn, string])[])
        expect(barLines(drawn(given))[2]).toContain(said);
      expect(epochsOf(drawn({ starter: drifts }))[1]?.starter_tally).toEqual({ wins: 0, losses: 0, ties: 6 });
    });

    it("stands in for a reference control without power, by what flipped, and never for a judged one", () => {
      const quarter = mirrored([0.2, 0.8], [0.8, 0.2]);
      const four = mirrored([true, false, true, false], [false, true, false, true]);
      for (const [given, counts, validity, objective] of [
        [{ starter: drifts, noise: ZERO }, { controls: 1, tied: 0 }, 1, 0],
        [{ starter: apart, noise: MIXED }, { controls: 1, either: 0 }, 0, 1],
        [{ starter: drifts, noise: ZERO, judged: true }, { controls: 0, tied: 1 }, 0, 0],
        [{ starter: four, noise: ZERO, each: 4 }, { controls: 0 }, 0, 0],
        [{ starter: () => [true, false, true, true], noise: ZERO, each: 4 }, { controls: 1 }, 1, 0],
        [{ starter: alike, objectives: quarter, noise: ZERO }, { controls: 1 }, 0, 1],
      ] as const satisfies readonly (readonly [Drawn, JsonObject, number, number])[]) {
        const [epoch] = epochsOf(drawn(given));
        expect(epoch?.falsePromotion).toMatchObject({
          errors: 0,
          ...counts,
          byMeasure: {
            validity: { controls: validity, errors: 0 },
            objective: { controls: objective, errors: 0 },
          },
        });
      }
      expect(barLines(drawn({ starter: drifts, noise: ZERO }))[1]).toContain(
        "1 powered A/A control: 0 one-sided (95% bound 95%), 0 two-sided false positives (1 starter split-arm fallback where reference was unpowered).",
      );
      const { bySession } = climbReportData(drawn({ starter: apart, noise: MIXED })).splits;
      expect([...bySession.values()].map(({ vetoed }) => vetoed)).toEqual([false]);
    });

    it("tells in how many comparisons no rollout differed, in validity and in score", () => {
      const every = (...measures: [number, number]) =>
        objectiveLog(
          0.05,
          "tied",
          Object.fromEntries([0, 1, 2, 3, 4, 5].map((nth) => [`t${String(nth)}`, measures])),
        );
      for (const [log, valid, objective] of [
        [drawn({ starter: alike }), 1, 1],
        [drawn({ starter: drifts }), 0, 0],
        [objectiveLog(0.05), 1, 0],
        [every(1, 1), 1, 1],
        [every(1, 1 + 1e-9), 1, 1],
        [every(1, 0.98), 1, 0],
      ] as const) {
        const line = barLines(log)[3] ?? "";
        expect(line).toStartWith(`- Rollout consistency: in ${String(valid)} comparison`);
        expect(line).toContain(`and in ${String(objective)} uniform objective scores as well`);
      }
      expect(barLines(drawn({ starter: alike }))[3]).toEndWith(
        "in 1 uniform objective scores as well (g-2, zero split-arm variance on either arm). Observational only.",
      );
    });
  });

  it("reverts an unconfirmed second promotion to the confirmed ancestor without a repeat starter read, counts it against patience, and ignores not-scored starter reads", () => {
    const plan: Plan = {
      patience: 2,
      unprepared: false,
      practice: 0,
      wanted: { target: 6, level: 0.1, solves: 2 },
      prompted: false,
      admits: [],
      left: null,
      promotions: null,
    };
    const tasks6 = ["t1", "t2", "t3", "t4", "t5", "t6"];
    const report = (
      session: string,
      old: string,
      fresh: string,
      reading: string,
      diffs: readonly number[],
    ) => [
      event("comparison.started", { session, old, fresh, starter: "S" }),
      event(REPORTED, {
        session,
        old,
        fresh,
        starter: "S",
        level: 0.1,
        reading,
        versions: tasks6,
        scored: { differences: [...diffs] },
        valid: { old: [2, 2, 2], fresh: [2, 2, 2], informative: { old: 4, fresh: 4 } },
      }),
    ];
    const base: LogEvent[] = [
      event("campaign.opened", { patience: 2 }),
      event("checker.read", { contract: "c", checks: "k", faults: [] }),
      event("contract.frozen", { contract: "c", checks: "k" }),
      ...tasks6.flatMap(heldOut),
      event("build.finished", { session: "b-1", harness: "h1", changed: true, ended: "finished" }),
      ...report("g-1", "S", "h1", "step", [1, 1, 1, 1, 1, 0]),
      promotedTo("h1", "S"),
      ...["x1", "x2", "x3", "x4", "x5", "x6"].flatMap(heldOut),
      ...report("g-2", "h1", "S", "no-step", [-1, -1, -1, -1, -1, 0]),
      event("build.finished", { session: "b-2", harness: "h2", changed: true, ended: "finished" }),
      ...report("g-3", "h1", "h2", "step", [1, 1, 1, 1, 1, 0]),
      promotedTo("h2", "h1"),
      ...["y1", "y2", "y3", "y4", "y5", "y6"].flatMap(heldOut),
    ];
    const underpowered = [...base, ...report("g-4", "h2", "S", "no-step", [-1, -1, -1, 0, 0, 0])];
    expect(epochsOf(underpowered).at(-1)).toMatchObject({
      confirmed: false,
      starter_tally: { wins: 3, losses: 0, ties: 3 },
    });
    const back = [...underpowered, event("harness.reverted", { harness: "h2", from: "h2" })];
    expect(epochsOf(back).at(-1)).toMatchObject({ reference: "h2", confirmed: false, reverted: true });
    const failedStarter = [...base, ...report("g-4", "h2", "S", "no-step", [1, 1, -1, -1, 0, 0])];
    const reverted = [...failedStarter, event("harness.reverted", { harness: "h1", from: "h2" })];
    const epochs = epochsOf(reverted);
    expect(epochs.at(-1)).toMatchObject({ reference: "h1", confirmed: true, reverted: true });
    expect(nextAction(reverted, plan).move).toBe("build");
    expect(stopRule(reverted)).toMatchObject({ sinceStep: 1, stop: false });
    expect(barLines(reverted)[0]).toContain("2 promotions (1 revert), 1 confirmed");
    expect(reverted.filter(({ kind }) => kind === "harness.promoted")).toHaveLength(2);
    expect(reverted.filter(({ kind }) => kind === "harness.reverted")).toHaveLength(1);
    expect(taskHistory(reverted, []).promoted).toContain("reverted to an earlier harness");
    expect(
      tasksByEpoch([
        event("task.gate", { version: "kept", outcome: "passed" }),
        event("task.gate", { version: "dropped", outcome: "rejected" }),
      ]),
    ).toEqual([["kept"]]);
    expect(
      climbReportData([
        event(REPORTED, {
          session: "g-v",
          level: 0.1,
          noise: { differences: [1, -1], flips: 1 },
          valid: { old: [0, 0, 2] },
        }),
        event(REPORTED, {
          session: "g-o",
          level: 0.1,
          noise: { differences: [1, -1], flips: 0, judging: "measured" },
          valid: { old: [0, 2, 0] },
        }),
        event(REPORTED, {
          session: "g-omitted",
          level: 0.1,
          noise: { differences: [1, 1, 1, 1, 1, 1], flips: 0, judging: "omitted" },
          valid: { old: [0, 2, 0] },
        }),
        event(REPORTED, { session: "g-even", level: 0.1, noise: { differences: [0], flips: 0 } }),
        event(REPORTED, { session: "g-none", level: 0.1, noise: { differences: [], flips: 0 } }),
      ]).controls.map(({ slice, tied, vetoed }) => [slice, tied, vetoed]),
    ).toEqual([
      ["validity", false, false],
      ["objective", false, false],
      ["objective", true, false],
      ["objective", false, false],
    ]);
  });

  describe("a comparison's draw and its cap", () => {
    const named = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, at) => `${prefix}-${String(at)}`);
    const compared = (session: string, old: string, fresh: string, tasks: string[], more: JsonObject) => [
      event("comparison.started", { session, old, fresh, starter: "S", tasks }),
      event(REPORTED, { session, old, fresh, starter: "S", level: 0.02, versions: tasks, ...more }),
    ];
    const pre = named("pre", 4);
    const climbed = [
      event("campaign.opened", { patience: 2 }),
      event("checker.read", { contract: "c", checks: "k", faults: [] }),
      event("contract.frozen", { contract: "c", checks: "k" }),
      ...pre.flatMap(heldOut),
      ...compared("g-1", "S", "h1", pre, { reading: "step", scored: { differences: [1, 1, 1, 1] } }),
      promotedTo("h1", "S"),
    ];
    const unjudged = [
      ...climbed,
      ...named("fresh", 20).flatMap(heldOut),
      event("solve.started", { solve: "s-1", task: "pre-0", harness: "S", condition: "cond-1" }),
      event("solve.finished", { solve: "s-1", ending: { outcome: "pass" }, billed: 1 }),
    ];
    const item = { id: "j1", kind: "judge", weight: 1, criteria: "c" };
    const objective = { quantity: "q", direction: "higher", items: [item] };
    const judged = [...unjudged, event("exam.drafted", { session: "d-1", draft: { objective } })];
    const planAt = (dollars: number, more: Partial<Plan["wanted"]> = {}): Plan => ({
      patience: 2,
      unprepared: false,
      practice: null,
      wanted: { target: 20, level: 0.02, solves: 2, ...more },
      prompted: false,
      admits: [],
      left: { dollars, reserve: 1 },
      promotions: null,
    });

    it("takes no family past its share, also where an unscored comparison held the others", () => {
      const inFamily = (version: string) => [
        event("task.proposed", { version, family: version.slice(0, 1) }),
        event("task.gate", { version, outcome: "passed", gate: 1 }),
      ];
      const others = [...named("b", 8), ...named("c", 7)];
      const log = [
        ...climbed,
        ...others.flatMap(inFamily),
        ...compared("g-ns", "h1", "S", others, { reading: "not-scored" }),
        ...named("a", 15).flatMap(inFamily),
      ];
      const { tasks } = scoredSet(log, 15, "c");
      expect(tasks).toHaveLength(15);
      const families = Map.groupBy(tasks, (version) => version.slice(0, 1));
      expect(Math.max(...[...families.values()].map((own) => own.length))).toBeLessThanOrEqual(6);
    });

    it("is refused where the cap falls short of its solves, and of its readings too under a judge", () => {
      expect(planOf(judged, { unprepared: false, level: 0.02 }).wanted.judged).toBe(true);
      for (const [log, plan, short] of [
        [unjudged, planAt(80), false],
        [unjudged, planAt(79), true],
        [judged, planAt(80), true],
        [judged, planAt(125), false],
        [unjudged, planAt(80, { judged: true }), true],
        [unjudged, planAt(125, { judged: true }), false],
      ] as const)
        expect(campaignState(log, plan).refused.has("cap-short")).toBe(short);
      const budget = { dollars: 81, reserve: 1 };
      for (const [log, said] of [
        [unjudged, "no refusal"],
        [judged, "refused cap-short"],
      ] as const) {
        const drafted = [
          event("campaign.opened", { freshIncumbent: true, patience: 2, budget }),
          ...log.slice(1),
        ];
        const lines = drawLines(drafted, { target: 20, level: 0.02 }).join("\n");
        expect(lines).toContain("next comparison at target 20: 20 frontier tasks");
        expect(lines).toContain(said);
      }
    });

    it("reads the newest harness against the reference, past a comparison against an older one", () => {
      const rebuilt = [...unjudged, event("build.checkpoint", { session: "b-9", harness: "h9" })];
      const { reference } = campaignState(unjudged, planAt(80));
      const readOf = (...sides: (readonly [string | null, string])[]) =>
        campaignState(
          [
            ...rebuilt,
            ...sides.flatMap(([old, fresh]) => {
              const terms = { session: ["g", old, fresh].join("-"), old, fresh };
              return [
                event("comparison.started", { ...terms, starter: "S" }),
                event(REPORTED, { ...terms, reading: "no-step" }),
              ];
            }),
          ],
          planAt(80),
        ).read?.fresh;
      expect(readOf(["older", "h9"], [reference, "h8"])).toBeUndefined();
      expect(readOf([reference, "h9"], [reference, "h8"])).toBe("h9");
      const again = [...unjudged, ...compared("g-2", "h1", "h2", pre, { reading: "step" })];
      const since = (log: readonly LogEvent[]) =>
        campaignState(log, planAt(80)).sinceReference.map(({ id }) => id);
      expect([since(again), since([...again, promotedTo("h2", "h1")])]).toEqual([["g-2"], []]);
    });
  });
});
