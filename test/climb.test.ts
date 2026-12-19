import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { drawLines } from "#skills/comparison-reading/scripts/size.ts";
import { stopRule } from "../src/campaign/admission.ts";
import {
  climbReportData,
  type Epoch,
  epochsOf,
  needsStarterCheck,
  postPromotionOutcome,
  starterTarget,
  tasksByEpoch,
} from "../src/campaign/climb.ts";
import { planOf } from "../src/campaign/opening.ts";
import { scoredSet } from "../src/campaign/round.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { campaignState, type Plan } from "../src/campaign/state.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { examine } from "../src/examiner/session.ts";
import { conditionId, settingId } from "../src/kernel/condition.ts";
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
import { asRecord, isNumber, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { keysIf } from "../src/meta/optional-key.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { requireJsonValue } from "../src/meta/stable-json.ts";
import { ANSWER_FILE } from "../src/tools/answer.ts";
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
        "--admit",
        "check-product",
        "--practice",
        "2",
        "--target",
        "8",
        "--patience",
        "3",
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
            family: "fixture",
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
    const stepped = event(REPORTED, {
      ...attempt("g-1", "S", "h2").data,
      frontier: { differences: [1, 1] },
    });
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
      { reading: "step", fresh: "S", points },
    ];
    expect(validityOf(steps, [opened])).toMatchObject({ stepped: 1, onValidity: 1 });
    expect(validityOf(steps, [promoted])).toMatchObject({ stepped: 2, onValidity: 2 });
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

  it("reads the starter against itself on the halves of its own solves and falls back to it in honesty only when the reference A/A is unpowered on a non-judged starter read", () => {
    const starterLine = (events: readonly LogEvent[]) => barLines([opened, ...events])[2];
    let solves = 0;
    const solved = (
      session: string,
      task: string,
      harness: string,
      valid: readonly boolean[],
      objectives?: readonly number[],
    ) => {
      const ran = condition(task, harness);
      const id = conditionId(ran);
      return [
        event("condition.recorded", { id, condition: requireJsonValue(ran) }),
        ...valid.flatMap((each, at) => {
          solves += 1;
          const solve = `s-${String(solves)}`;
          const ending = each ? { outcome: "pass" } : { outcome: "fail", kind: "no-answer" };
          return [
            event("solve.started", { solve, condition: id, comparison: session }),
            event("solve.finished", { solve, ending }),
            ...(each && objectives !== undefined
              ? [event("verdict", { solve, kind: "pass", objective: objectives[at] ?? 0 })]
              : []),
          ];
        }),
      ];
    };
    const TASKS6 = ["v1", "v2", "v3", "v4", "v5", "v6"];
    const compared = (
      session: string,
      old: string,
      fresh: string,
      each: number,
      extra: {
        readonly starter: (place: number) => readonly boolean[];
        readonly starterObjectives?: (place: number) => readonly number[];
        readonly noise?: readonly number[];
        readonly judged?: boolean;
      },
    ) => [
      event("comparison.started", {
        session,
        old,
        fresh,
        starter: "S",
        ...keysIf(extra.judged === true, () => ({
          judge: { weights: { code: 0.5, judge: 0.5, step: 0.5 } },
        })),
      }),
      ...TASKS6.flatMap((task, place) => [
        ...solved(
          session,
          task,
          old,
          Array.from({ length: each }, () => true),
        ),
        ...solved(session, task, fresh, extra.starter(place), extra.starterObjectives?.(place)),
      ]),
      event(REPORTED, {
        ...reported(session, old, fresh, extra.noise).data,
        solves: each,
        setting: SETTING,
        versions: TASKS6,
        scored: { differences: TASKS6.map(() => 0) },
        ...keysIf(extra.starterObjectives !== undefined, () => ({
          objective: { direction: "lower" },
        })),
      }),
    ];
    const promoted = [reported("g-1", "S", "h1"), promotedTo("h1", "S"), ...TASKS6.flatMap(heldOut)];
    const [drifts, alike, once] = [() => [true, false], () => [true, true], () => [true]];
    const apart = (place: number) => (place % 2 === 0 ? [true, false] : [false, true]);
    expect(starterLine([...promoted, ...compared("g-2", "h1", "S", 2, { starter: apart })])).toBe(
      "- Baseline A/A control: 1 split-arm starter comparison, 1 powered A/A control: 0 one-sided (95% bound 95%), 1 two-sided false positives, 0 tied every task. Used by honesty where the reference A/A is unpowered; observational otherwise.",
    );
    expect(starterLine([...promoted, ...compared("g-2", "h1", "S", 2, { starter: drifts })])).toContain(
      "1 powered A/A control: 0 one-sided (95% bound 95%), 0 two-sided false positives, 0 tied every task.",
    );
    expect(starterLine([...promoted, ...compared("g-2", "h1", "S", 2, { starter: alike })])).toContain(
      "1 split-arm starter comparison, 0 powered A/A controls: 0 one-sided (95% bound 100%), 0 two-sided false positives, 1 tied every task.",
    );
    const allZero = [0, 0, 0, 0, 0, 0];
    const tiedRefLog = [
      opened,
      ...promoted,
      ...compared("g-2", "h1", "S", 2, { starter: drifts, noise: allZero }),
    ];
    expect(epochsOf(tiedRefLog)[0]?.falsePromotion).toMatchObject({
      controls: 1,
      errors: 0,
      tied: 0,
      byMeasure: { validity: { controls: 1, errors: 0 }, objective: { controls: 0, errors: 0 } },
    });
    expect(barLines(tiedRefLog)[1]).toContain(
      "1 powered A/A control: 0 one-sided (95% bound 95%), 0 two-sided false positives (1 starter split-arm fallback where reference was unpowered).",
    );
    const poweredRefLog = [
      opened,
      ...promoted,
      ...compared("g-2", "h1", "S", 2, { starter: apart, noise: [1, -1, 1, -1, 1, -1] }),
    ];
    expect(epochsOf(poweredRefLog)[0]?.falsePromotion).toMatchObject({
      controls: 1,
      errors: 0,
      either: 0,
      byMeasure: { validity: { controls: 0, errors: 0 }, objective: { controls: 1, errors: 0 } },
    });
    const judgedTiedLog = [
      opened,
      ...promoted,
      ...compared("g-2", "h1", "S", 2, { starter: drifts, noise: allZero, judged: true }),
    ];
    expect(epochsOf(judgedTiedLog)[0]?.falsePromotion).toMatchObject({
      controls: 0,
      tied: 1,
    });
    expect(barLines(judgedTiedLog)[2]).toBe(
      "- Baseline A/A control: 1 judged starter comparison excluded (no starter split-arm judge votes). Observational only.",
    );
    const fourMirrored = (place: number) =>
      place % 2 === 0 ? [true, false, true, false] : [false, true, false, true];
    const fourLog = [
      opened,
      ...promoted,
      ...compared("g-2", "h1", "S", 4, { starter: fourMirrored, noise: allZero }),
    ];
    expect(epochsOf(fourLog)[0]?.falsePromotion.byMeasure).toEqual({
      validity: { controls: 0, errors: 0 },
      objective: { controls: 0, errors: 0 },
    });
    const fourFlips = [
      opened,
      ...promoted,
      ...compared("g-2", "h1", "S", 4, { starter: () => [true, false, true, true], noise: allZero }),
    ];
    expect(epochsOf(fourFlips)[0]?.falsePromotion.byMeasure).toEqual({
      validity: { controls: 1, errors: 0 },
      objective: { controls: 0, errors: 0 },
    });
    const none = "- Baseline A/A control: no split-arm starter comparison recorded yet. Observational only.";
    expect(starterLine([...promoted, ...compared("g-2", "h1", "S", 1, { starter: once })])).toBe(none);
    expect(starterLine([...promoted, ...compared("g-2", "h1", "h2", 2, { starter: drifts })])).toBe(none);
    const log = [opened, ...promoted, ...compared("g-2", "h1", "S", 2, { starter: drifts })];
    expect(epochsOf(log)[1]?.starter_tally).toEqual({ wins: 0, losses: 0, ties: 6 });
    const repeats = (events: readonly LogEvent[]) => barLines([opened, ...events])[3];
    expect(repeats([...promoted, ...compared("g-2", "h1", "S", 2, { starter: alike })])).toBe(
      "- Rollout consistency: in 1 comparison both arms had uniform validity across all rollouts per task, and in 1 uniform objective scores as well (g-2, zero split-arm variance on either arm). Observational only.",
    );
    expect(repeats([...promoted, ...compared("g-2", "h1", "S", 2, { starter: drifts })])).toBe(
      "- Rollout consistency: in 0 comparisons both arms had uniform validity across all rollouts per task, and in 0 uniform objective scores as well. Observational only.",
    );
    expect(barLines(objectiveLog(0.05))[3]).toBe(
      "- Rollout consistency: in 1 comparison both arms had uniform validity across all rollouts per task, and in 0 uniform objective scores as well. Observational only.",
    );
    const objStarterLog = [
      opened,
      ...promoted,
      ...compared("g-2", "h1", "S", 2, {
        starter: alike,
        starterObjectives: (place) => (place % 2 === 0 ? [0.2, 0.8] : [0.8, 0.2]),
        noise: allZero,
      }),
    ];
    expect(epochsOf(objStarterLog)[0]?.falsePromotion.byMeasure).toEqual({
      validity: { controls: 0, errors: 0 },
      objective: { controls: 1, errors: 0 },
    });
    const every = (measures: readonly [number, number]) =>
      Object.fromEntries(["t0", "t1", "t2", "t3", "t4", "t5"].map((task) => [task, measures]));
    const measured = (measures: readonly [number, number]) =>
      /and in (\d+) uniform objective scores/u.exec(
        barLines(objectiveLog(0.05, "tied", every(measures)))[3] ?? "",
      )?.[1];
    expect(measured([1, 1])).toBe("1");
    expect(measured([1, 1 + 1e-9])).toBe("1");
    expect(measured([1, 0.98])).toBe("0");
  });

  it("reverts an unconfirmed second promotion to the confirmed ancestor without a repeat starter read, counts it against patience, and ignores not-scored starter reads", () => {
    const plan: Plan = {
      patience: 2,
      unprepared: false,
      practice: 0,
      wanted: { target: 6, level: 0.1, solves: 2 },
      pastStop: null,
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
    const notScored = [...base, ...report("g-4", "h2", "S", "not-scored", [])];
    expect(nextAction(notScored, plan).move).not.toBe("revert");
    const underpowered = [...base, ...report("g-4", "h2", "S", "no-step", [-1, -1, -1, 0, 0, 0])];
    expect(epochsOf(underpowered).at(-1)).toMatchObject({
      confirmed: false,
      starter_tally: { wins: 3, losses: 0, ties: 3 },
    });
    expect(nextAction(underpowered, plan)).toMatchObject({ move: "revert", harness: "h1" });
    const allTied = [...base, ...report("g-4", "h2", "S", "no-step", [0, 0, 0, 0, 0, 0])];
    expect(nextAction(allTied, plan)).toMatchObject({ move: "revert", harness: "h1" });
    const failedStarter = [...base, ...report("g-4", "h2", "S", "no-step", [1, 1, -1, -1, 0, 0])];
    expect(nextAction(failedStarter, plan)).toMatchObject({ move: "revert", harness: "h1" });
    const reverted = [...failedStarter, event("harness.reverted", { harness: "h1", from: "h2" })];
    const epochs = epochsOf(reverted);
    expect(epochs.at(-1)).toMatchObject({ reference: "h1", confirmed: true, reverted: true });
    expect(needsStarterCheck(reverted)).toBe(false);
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
      ]).controls.map(({ slice }) => slice),
    ).toEqual(["validity", "objective"]);
  });

  it("sizes wholly-fresh unjudged starter targets to poweredFloor, preserves family caps, and aligns judged caps", () => {
    const pre = Array.from({ length: 4 }, (_, i) => `pre-${String(i)}`);
    const fresh = Array.from({ length: 20 }, (_, i) => `fresh-${String(i)}`);
    const promotedBase: LogEvent[] = [
      event("campaign.opened", { patience: 2 }),
      event("checker.read", { contract: "c", checks: "k", faults: [] }),
      event("contract.frozen", { contract: "c", checks: "k" }),
      ...pre.flatMap(heldOut),
      event("comparison.started", { session: "g-1", old: "S", fresh: "h1", starter: "S", tasks: pre }),
      event(REPORTED, {
        session: "g-1",
        old: "S",
        fresh: "h1",
        starter: "S",
        level: 0.02,
        reading: "step",
        versions: pre,
        scored: { differences: [1, 1, 1, 1] },
      }),
      promotedTo("h1", "S"),
      ...fresh.flatMap(heldOut),
    ];
    expect(starterTarget(promotedBase, 0.02, 20, false)).toBe(15);
    expect(starterTarget(promotedBase, 0.02, 20, true)).toBe(20);
    expect(starterTarget(promotedBase, 0.02, 12, false)).toBe(12);
    expect(starterTarget(promotedBase, -0.01, 20, false)).toBe(20);
    expect(starterTarget(promotedBase, 1, 20, false)).toBe(20);
    const revertedLog = [...promotedBase, event("harness.reverted", { harness: "S", from: "h1" })];
    expect(starterTarget(revertedLog, 0.02, 20, false)).toBe(20);
    const confirmedLog: LogEvent[] = [
      ...promotedBase,
      event("comparison.started", {
        session: "g-2",
        old: "h1",
        fresh: "S",
        starter: "S",
        tasks: fresh.slice(0, 15),
      }),
      event(REPORTED, {
        session: "g-2",
        old: "h1",
        fresh: "S",
        starter: "S",
        level: 0.02,
        reading: "no-step",
        versions: fresh.slice(0, 15),
        scored: { differences: Array.from({ length: 15 }, () => -1000) },
      }),
    ];
    expect(starterTarget(confirmedLog, 0.02, 20, false)).toBe(20);

    const familyTask = (version: string, family: string): LogEvent[] => [
      event("task.proposed", { version, family }),
      event("task.gate", { version, outcome: "passed", gate: 1 }),
    ];
    const famB = Array.from({ length: 8 }, (_, i) => `b-${String(i)}`);
    const famC = Array.from({ length: 7 }, (_, i) => `c-${String(i)}`);
    const famA = Array.from({ length: 15 }, (_, i) => `a-${String(i)}`);
    const familyLog: LogEvent[] = [
      ...promotedBase.slice(0, promotedBase.findIndex(({ kind }) => kind === "harness.promoted") + 1),
      ...famB.flatMap((v) => familyTask(v, "B")),
      ...famC.flatMap((v) => familyTask(v, "C")),
      event("comparison.started", {
        session: "g-ns",
        old: "h1",
        fresh: "S",
        starter: "S",
        tasks: [...famB, ...famC],
      }),
      event(REPORTED, {
        session: "g-ns",
        old: "h1",
        fresh: "S",
        starter: "S",
        level: 0.02,
        reading: "not-scored",
        versions: [...famB, ...famC],
      }),
      ...famA.flatMap((v) => familyTask(v, "A")),
    ];
    const famTarget = starterTarget(familyLog, 0.02, 20, false);
    expect(famTarget).toBe(15);
    const famDrawn = scoredSet(familyLog, famTarget, "c").tasks;
    expect(famDrawn).toHaveLength(15);
    const counts = new Map<string, number>();
    for (const v of famDrawn) {
      const fam = v.split("-")[0] ?? v;
      counts.set(fam, (counts.get(fam) ?? 0) + 1);
    }
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(6);

    const billedSolve: LogEvent[] = [
      event("solve.started", { solve: "s-1", task: "pre-0", harness: "S", condition: "cond-1" }),
      event("solve.finished", { solve: "s-1", ending: { outcome: "pass" }, billed: 1 }),
    ];
    const planAt = (dollars: number): Plan => ({
      patience: 2,
      unprepared: false,
      practice: null,
      wanted: { target: 20, level: 0.02, solves: 2 },
      pastStop: null,
      prompted: false,
      admits: [],
      left: { dollars, reserve: 1 },
      promotions: null,
    });
    const unjudgedLog = [...promotedBase, ...billedSolve];
    expect(campaignState(unjudgedLog, planAt(65)).refused.has("cap-short")).toBe(false);
    expect(campaignState(unjudgedLog, planAt(59)).refused.has("cap-short")).toBe(true);
    const drawUnjudged = drawLines(
      [
        event("campaign.opened", { patience: 2, budget: { dollars: 66, reserve: 1 } }),
        ...unjudgedLog.slice(1),
      ],
      { target: 20, level: 0.02 },
    ).join("\n");
    expect(drawUnjudged).toContain("next comparison at target 15: 15 frontier tasks");
    expect(drawUnjudged).toContain("no refusal");
    const judgedLog: LogEvent[] = [
      ...unjudgedLog,
      event("exam.drafted", {
        session: "d-1",
        draft: {
          objective: {
            quantity: "q",
            direction: "higher",
            items: [{ id: "j1", kind: "judge", weight: 1, criteria: "c" }],
          },
        },
      }),
    ];
    expect(planOf(judgedLog, { unprepared: false, level: 0.02 }).wanted.judged).toBe(true);
    const drawJudged = drawLines(
      [event("campaign.opened", { patience: 2, budget: { dollars: 81, reserve: 1 } }), ...judgedLog.slice(1)],
      { target: 20, level: 0.02 },
    ).join("\n");
    expect(drawJudged).toContain("next comparison at target 20: 20 frontier tasks");
    expect(drawJudged).toContain("refused cap-short");
    expect(campaignState(judgedLog, planAt(80)).refused.has("cap-short")).toBe(true);
    expect(campaignState(judgedLog, planAt(125)).refused.has("cap-short")).toBe(false);
    expect(
      campaignState(unjudgedLog, {
        ...planAt(80),
        wanted: { ...planAt(80).wanted, judged: true },
      }).refused.has("cap-short"),
    ).toBe(true);
    expect(
      campaignState(unjudgedLog, {
        ...planAt(125),
        wanted: { ...planAt(125).wanted, judged: true },
      }).refused.has("cap-short"),
    ).toBe(false);
  });
});
