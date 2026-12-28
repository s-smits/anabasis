import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type LogEvent, read } from "#src/kernel/log.ts";
import { poolOf } from "#src/kernel/reports.ts";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isString, type JsonObject, textOf } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { basename, join } from "#src/meta/path.ts";
import { type AnswerOf, type Endpoint, type Query, type Tier, TOKEN_HEADER } from "../src/models.ts";
import { handleApiRequest } from "../src/server/api.ts";
import { campaignsFound } from "../src/server/logs.ts";
import { campaignReading, campaignRow, factsIn, steppedOf } from "../src/server/campaigns.ts";
import { type Fixture, MARKERS, writeFixtureCampaign, writeLedCampaign } from "./fixture-campaign.ts";

interface Copied {
  readonly root: string;
  readonly dir: string;
}

const TOKEN = "fake-token-of-the-readings-test";
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ana-ui-readings-")));
let fixture: Fixture;
let logged: readonly LogEvent[] = [];
let copies = 0;

let KEY = "";

beforeAll(() => {
  fixture = writeFixtureCampaign(join(scratch, "main"));
  KEY = fixture.key;
  logged = read(fixture.log);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function ask<Name extends Endpoint>(
  endpoint: Name,
  query: Query<Name>,
  tier: Tier,
  root: string = fixture.root,
  now?: () => number,
): Promise<{ readonly status: number; readonly text: string; readonly answer: AnswerOf<Name> }> {
  const values: Readonly<Record<string, string | undefined>> = query;
  const search = new URLSearchParams(
    Object.entries(values).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
  );
  const response = await handleApiRequest(
    { repo: root, trees: "directory", token: TOKEN, examSide: tier === "exam", now },
    new Request(`http://127.0.0.1:5173/api/${endpoint}?${search.toString()}`, {
      headers: { host: "127.0.0.1:5173", [TOKEN_HEADER]: TOKEN },
    }),
  );
  const text = await response.text();
  return { status: response.status, text, answer: parseJsonAs<AnswerOf<Name>>(text) };
}

function copy(): Copied {
  copies += 1;
  const root = join(scratch, `copy-${String(copies)}`);
  cpSync(fixture.root, root, { recursive: true });
  return { root, dir: join(root, ".ana", "d2", fixture.name) };
}

async function everything(tier: Tier): Promise<string[]> {
  const texts: string[] = [];
  const said = async <Name extends Endpoint>(endpoint: Name, query: Query<Name>) => {
    const { status, text, answer } = await ask(endpoint, query, tier);
    expect({ endpoint, query, status }).toEqual({ endpoint, query, status: 200 });
    texts.push(text);
    return answer;
  };
  await said("campaigns", {});
  const reading = await said("campaign", { key: KEY });
  for (const move of reading.moves) await said("move", { key: KEY, move: String(move.index) });
  const grid = await said("tasks", { key: KEY });
  for (const row of grid.rows) await said("task", { key: KEY, id: row.version });
  const solves = new Set<string>();
  const timeline = await said("log", { key: KEY });
  for (const row of timeline.rows) if (row.solve !== null) solves.add(row.solve);
  for (const id of solves) await said("solve", { key: KEY, id });
  const digests = reading.harnesses.flatMap(({ digest }) => (digest === null ? [] : [digest]));
  for (const digest of digests) {
    const { files } = await said("harness", { key: KEY, digest });
    for (const { path } of files) await said("harness-file", { key: KEY, digest, path });
  }
  for (const [at, a] of digests.entries()) {
    const b = digests[at + 1];
    if (b !== undefined) await said("harness-diff", { key: KEY, a, b });
  }
  return texts;
}

test("lists the selected Git repository even when the server runs elsewhere", () => {
  const { root } = copy();
  gitText(root, "init", "-q");
  const { found, issues } = campaignsFound({ repo: root, trees: "worktrees" });
  expect(issues).toEqual([]);
  expect(found.map((run) => run.name)).toContain(fixture.name);
  expect(new Set(found.map((run) => run.tree))).toEqual(new Set([root]));
  const twin = join(scratch, "twin", basename(root));
  gitText(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "t");
  gitText(root, "worktree", "add", "-q", twin);
  cpSync(join(root, ".ana"), join(twin, ".ana"), { recursive: true });
  const both = campaignsFound({ repo: root, trees: "worktrees", now: () => Date.now() + 5000 }).found;
  expect(both.length).toBe(2 * found.length);
  expect(new Set(both.map((run) => run.key)).size).toBe(both.length);
});

describe("what a comparison came to", () => {
  test("counts an A/A step where its one-sided test of the scores without the bill clears the level", async () => {
    const units = `${KEY.split("/")[0] ?? ""}/${fixture.units}`;
    const { answer: controlReading } = await ask("campaign", { key: units }, "default");
    const control = controlReading.comparisons.find(({ id }) => id === "c-1");
    expect([control?.noise?.tally, (control?.noise?.p ?? 0) > (control?.level ?? 1)]).toEqual([
      { wins: 0, losses: 4, ties: 0 },
      true,
    ]);
    expect([controlReading.counters.controls, controlReading.counters.controlSteps]).toEqual([3, 0]);
    const found = campaignsFound({ repo: fixture.root, trees: "directory" }).found.find(
      ({ name }) => name === fixture.units,
    );
    if (found === undefined) throw new Error("the units campaign exists");
    const events = read(found.path);
    for (const [unbilled, steps] of [
      [[0, 0, 0, 0], 0],
      [[1, 1, 1, -1], 0],
      [[1, 1, 1, 1], 3],
      [[-1, -1, -1, -1], 0],
    ] as const) {
      const log = {
        events: events.map((event) => {
          const noise = asRecord(event.data.noise);
          return event.kind === "comparison.reported" && noise !== null
            ? { ...event, data: { ...event.data, noise: { ...noise, unbilled } } }
            : event;
        }),
      };
      const row = campaignRow(found, factsIn(log), { process: null, tier: "default" });
      const reading = campaignReading(found, log, { row, tier: "default", issues: [] });
      expect([reading.counters.controls, reading.counters.controlSteps]).toEqual([3, steps]);
    }
    const omittedLog = {
      events: events.map((event) => {
        const noise = asRecord(event.data.noise);
        return event.kind === "comparison.reported" && noise !== null
          ? {
              ...event,
              data: { ...event.data, noise: { ...noise, unbilled: [1, 1, 1, 1], judging: "omitted" } },
            }
          : event;
      }),
    };
    const omittedRow = campaignRow(found, factsIn(omittedLog), { process: null, tier: "default" });
    const omittedReading = campaignReading(found, omittedLog, {
      row: omittedRow,
      tier: "default",
      issues: [],
    });
    expect([omittedReading.counters.controls, omittedReading.counters.controlSteps]).toEqual([0, 0]);
  });
});

describe("the scores a comparison is read on", () => {
  test("are those without the bill where a report of 26 October to 2 November holds them, else its differences, else its own tally", () => {
    const differences = [...Array.from({ length: 13 }, () => 10), -10, 0, 0];
    const unbilled = [60, 60, 30, ...Array.from({ length: 13 }, () => 0)];
    const scored = { wins: 13, losses: 1, ties: 2, p: 0.001, differences, unbilled, unsolved: 0 };
    expect(steppedOf(scored)).toEqual({ tally: { wins: 3, losses: 0, ties: 13 }, p: 0.125 });
    const { unbilled: _, ...before } = scored;
    expect(steppedOf(before).tally).toEqual({ wins: 13, losses: 1, ties: 2 });
    const skewed = { ...before, differences: [100, -1, -1, -1] };
    expect(steppedOf(skewed, "wilcoxon").p).toBeLessThan(steppedOf(skewed, "sign").p);
    const { differences: __, ...oldest } = before;
    expect(steppedOf(oldest)).toEqual({ tally: { wins: 13, losses: 1, ties: 2 }, p: 0.001 });
  });
});

describe("what carried a comparison's wins", () => {
  test("names the measure of every won and lost task and sums each side to the tally", async () => {
    const { answer } = await ask("campaign", { key: KEY }, "default");
    const reported = answer.comparisons.filter((bar) => bar.tally !== null && bar.carried !== null);
    expect(reported.length).toBeGreaterThan(0);
    const sum = ({ validity, code, judge }: { validity: number; code: number; judge: number }) =>
      validity + code + judge;
    for (const bar of reported) {
      const none = { validity: 0, code: 0, judge: 0 };
      expect({ id: bar.id, won: sum(bar.carried?.won ?? none) }).toEqual({
        id: bar.id,
        won: bar.tally?.wins ?? -1,
      });
      expect({ id: bar.id, lost: sum(bar.carried?.lost ?? none) }).toEqual({
        id: bar.id,
        lost: bar.tally?.losses ?? -1,
      });
      const { answer: detail } = await ask("move", { key: KEY, move: String(bar.move) }, "default");
      if (detail.kind !== "comparison") throw new Error(`${bar.id} is a comparison`);
      for (const task of detail.tasks) {
        const decided = task.outcome === "won" || task.outcome === "lost";
        expect({ task: task.task, outcome: task.outcome, carried: task.carried !== null }).toEqual({
          task: task.task,
          outcome: task.outcome,
          carried: decided,
        });
      }
    }
    expect(answer.comparisons.filter((bar) => bar.tally === null).every((bar) => bar.carried === null)).toBe(
      true,
    );
  });
});

describe("an open Builder session's practice solves", () => {
  test("lists the solves its head counts, past an Examiner session the Builder began", async () => {
    const root = join(scratch, "led");
    const key = writeLedCampaign(root);
    const { answer: reading } = await ask("campaign", { key }, "default", root);
    const session = reading.moves.find((move) => move.step === "builder" && move.id === "b-1");
    expect(session?.step === "builder" ? session.practiceSolves : null).toBe(1);
    const { answer } = await ask("move", { key, move: String(session?.index) }, "default", root);
    expect(answer.kind === "session" ? answer.solves.length : null).toBe(1);
  });
});

describe("the wall between the tiers", () => {
  test("holds every hidden value, answer and check name out of every default-tier answer, which the exam tier shows", async () => {
    const shown = (await everything("default")).join("\n");
    const exam = (await everything("exam")).join("\n");
    const found = (text: string) => Object.values(MARKERS).map((marker) => [marker, text.includes(marker)]);
    expect(found(shown)).toEqual(Object.values(MARKERS).map((marker) => [marker, false]));
    expect(found(exam)).toEqual(Object.values(MARKERS).map((marker) => [marker, true]));
  });

  test("withholds a ruling in both tiers while a person's label of its rejection is still to come, and shows a label that stands", async () => {
    for (const id of fixture.withheld) {
      for (const tier of ["default", "exam"] as const) {
        const { answer } = await ask("solve", { key: KEY, id }, tier);
        expect({
          id,
          tier,
          withheld: answer.withheld,
          ruling: "ruling" in answer,
          row: "ruling" in answer.solve,
        }).toEqual({ id, tier, withheld: "label", ruling: false, row: false });
      }
    }
    const { answer: campaign } = await ask("campaign", { key: KEY }, "default");
    const move = campaign.moves.find((each) => each.step === "comparison" && each.id === "b-2");
    expect(move).toBeDefined();
    const settled = (await ask("move", { key: KEY, move: String(move?.index) }, "exam")).answer;
    if (settled.kind !== "comparison") throw new Error("b-2 is a comparison");
    const labelled = settled.tasks
      .flatMap(({ fresh }) => fresh)
      .find(({ ending }) => ending?.outcome === "fail" && ending.kind === "rejected");
    expect(labelled?.ruling).toBe("solver-fail");
    expect((await ask("solve", { key: KEY, id: labelled?.id ?? "" }, "exam")).answer.ruling?.by).toBe(
      "label",
    );
  });
});

describe("what a page says is what the log holds, in the tier that may see it", () => {
  const of = (kind: string, field: string, id: string) =>
    logged.flatMap(({ kind: each, data }) => (each === kind && data[field] === id ? [data] : []));
  const trace = (seat: string, field: string, id: string) => ({
    turns: of(`${seat}.turn`, field, id).map(({ turn, text }) => ({ turn, text })),
    calls: of(`${seat}.call`, field, id).map(({ turn, tool, text }, at) => ({
      seq: at + 1,
      turn,
      tool,
      result: text,
      truncated: false,
    })),
  });

  test("of a move", async () => {
    const events = logged;
    for (const tier of ["default", "exam"] as const) {
      const exam = tier === "exam";
      const { moves } = (await ask("campaign", { key: KEY }, tier)).answer;
      const grid = (await ask("tasks", { key: KEY }, tier)).answer;
      for (const move of moves) {
        const { answer } = await ask("move", { key: KEY, move: String(move.index) }, tier);
        if (answer.kind === "comparison") {
          const report = of("comparison.reported", "session", move.id).at(-1);
          const [scored, noise, valid] = [report?.scored, report?.noise, report?.valid].map(asRecord);
          const untied = Object.values(asRecord(report?.families) ?? {}).map((family) => {
            const tally = asRecord(asRecord(family)?.frontier);
            return Number(tally?.wins) + Number(tally?.losses);
          });
          const sensitivity = {
            frontier: {
              untied: Number(scored?.wins) + Number(scored?.losses),
              detectable: scored?.detectable,
              falseRate: scored?.falseRate,
            },
            informative: valid?.informative,
            unsolved: scored?.unsolved,
            points: report?.points,
            billed: report?.billed,
            noise: { flips: noise?.flips, detectable: noise?.detectable },
            families: { count: untied.filter((many) => many > 0).length, largest: Math.max(...untied) },
          };
          if (scored === null) expect(answer.sensitivity).toBeNull();
          else expect(answer.sensitivity).toMatchObject(sensitivity);
          const column = grid.columns.findIndex(({ id }) => id === move.id);
          const share = (side: readonly { readonly ending: { readonly outcome: string } | null }[]) => ({
            valid: side.filter(({ ending }) => ending?.outcome === "pass").length,
            solves: side.length,
          });
          for (const { task, taskId, outcome, old, fresh } of answer.tasks) {
            const row = grid.rows.find(({ version }) => version === task);
            expect([row?.id, row?.cells[column]]).toEqual([
              taskId ?? undefined,
              outcome === null ? null : { outcome, old: share(old), fresh: share(fresh) },
            ]);
          }
          continue;
        }
        const [began, ended] = ["build.started", "build.finished"].map((kind) =>
          events.findIndex((event) => event.kind === kind && event.data.session === move.id),
        );
        const practised = events
          .slice(began, ended)
          .flatMap(({ kind, data }) =>
            move.step === "builder" && kind === "solve.started" ? [data.solve] : [],
          );
        expect(answer.solves.map(({ id }) => id)).toEqual(practised.map((id) => textOf(id)));
        const seen = exam || move.step === "builder";
        const { turns, calls } = answer;
        expect({ tier, id: move.id, turns, calls }).toMatchObject({
          tier,
          id: move.id,
          ...(seen
            ? trace(move.step === "builder" ? "build" : "exam", "session", move.id)
            : { turns: undefined }),
        });
      }
    }
  });

  test("of a solve", async () => {
    const events = logged;
    const conditions = new Map(
      events.flatMap(({ kind, data }) =>
        kind === "condition.recorded" ? [[data.id, asRecord(data.condition)] as const] : [],
      ),
    );
    const comparisons = new Map(
      events.flatMap(({ kind, data }) =>
        kind === "comparison.started"
          ? [[data.session, { [textOf(data.old)]: "old", [textOf(data.fresh)]: "fresh" }] as const]
          : [],
      ),
    );
    for (const tier of ["default", "exam"] as const) {
      const exam = tier === "exam";
      for (const { kind, data: start } of events) {
        if (kind !== "solve.started") continue;
        const id = textOf(start.solve);
        const { solve, ...detail } = (await ask("solve", { key: KEY, id }, tier)).answer;
        const [end] = of("solve.finished", "solve", id);
        const under = conditions.get(start.condition);
        const side = isString(start.comparison)
          ? comparisons.get(start.comparison)?.[textOf(under?.harness)]
          : "practice";
        const steps = trace("solve", "solve", id);
        const finding = of("referee.finding", "solve", id).at(-1);
        if (exam && detail.withheld === null && detail.ruling?.by !== "label" && finding !== undefined) {
          expect(detail.ruling).toMatchObject({
            ruling: finding?.ruling,
            by: finding?.probeRows === undefined ? "host" : "referee",
            reason: finding?.reason,
          });
        }
        const ending = asRecord(end?.ending);
        expect(solve).toMatchObject({
          id,
          task: under?.task,
          taskId: start.task,
          harness: under?.harness,
          side,
          calls: steps.calls.length,
          ending: ending?.kind === "check" && !exam ? { outcome: "non-result", kind: "check" } : ending,
        });
        if (exam || side === "practice") expect(detail.trace).toMatchObject(steps);
        else expect(detail.trace).toBeUndefined();
      }
    }
  });

  test("of a task", async () => {
    const events = logged;
    const released = new Set(
      events.flatMap(({ kind, data }) =>
        kind === "task.state" && data.state === "released" ? [data.version] : [],
      ),
    );
    for (const tier of ["default", "exam"] as const) {
      const exam = tier === "exam";
      for (const { kind, data } of events) {
        if (kind !== "task.proposed") continue;
        const { answer } = await ask("task", { key: KEY, id: textOf(data.version) }, tier);
        const task = asRecord(data.task);
        expect([answer.input, answer.family, answer.hidden]).toEqual([
          exam || released.has(data.version) ? task?.publicInput : undefined,
          exam ? task?.family : undefined,
          exam ? task?.hidden : undefined,
        ]);
      }
    }
  });
});

describe("the rulings and the endings each tier may see", () => {
  test("sends a comparison's rulings by kind only while none of them is withheld, in both tiers", async () => {
    for (const tier of ["default", "exam"] as const) {
      const { answer: reading, text } = await ask("campaign", { key: KEY }, tier);
      const withheld = reading.comparisons.map(({ id, rulings }) => [id, rulings.withheld]);
      expect(withheld).toEqual([
        ["b-1", false],
        ["r-1", false],
        ["c-1", true],
        ["b-2", false],
        ["b-3", true],
        ["r-3", false],
        ["b-4", true],
        ["g-9", false],
      ]);
      for (const move of reading.moves) {
        if (move.step !== "comparison") continue;
        const bar = reading.comparisons.find(({ id }) => id === move.id);
        expect({ id: move.id, rulings: move.rulings }).toEqual({
          id: move.id,
          rulings: bar?.rulings ?? move.rulings,
        });
        expect(bar).toBeDefined();
      }
      const parsed = capturedJsonParse(text);
      expect(capturedJsonStringify(parsed).match(/"kinds":/gu)?.length).toBe(2 * 5);
      expect(reading.comparisons.find(({ id }) => id === "c-1")?.rulings).toEqual({
        withheld: true,
        ruled: 3,
      });
    }
  });

  test("holds the crash an environment ending quotes out of the next move in the default tier, before the ending is logged and after", async () => {
    const { root, dir } = copy();
    const marker = "crash-basalt-0202";
    const key = `${root.split("/").at(-1) ?? ""}/${fixture.name}`;
    const event = (at: string, kind: string, data: JsonObject) => `${JSON.stringify({ at, kind, data })}\n`;
    for (const at of ["01", "02", "03"]) {
      appendFileSync(
        join(dir, "log.jsonl"),
        event(`2026-09-29T${at}:00:00.000Z`, "exam.finished", {
          session: `e-crash-${at}`,
          ended: "crashed",
          crash: `${marker}: the provider refused`,
          held: [],
        }),
      );
    }
    const open = await ask("campaign", { key }, "default", root);
    expect(open.answer.nextMove).toMatchObject({ move: "end", ending: "environment" });
    expect(open.text.includes(marker)).toBe(false);
    expect(open.answer.nextMove?.line).toContain("environment");
    expect(open.answer.nextMove?.line).toContain(open.answer.nextMove?.why ?? "missing reason");
    const openExam = (await ask("campaign", { key }, "exam", root)).answer.nextMove;
    expect([openExam?.why, openExam?.line].map((said) => said?.includes(marker))).toEqual([true, true]);
    const why = `${marker}: the provider refused`;
    for (const ending of ["exam", "environment"] as const) {
      appendFileSync(
        join(dir, "log.jsonl"),
        event("2026-09-29T04:00:00.000Z", "campaign.move", { move: "accept", why }) +
          event("2026-09-29T04:00:00.000Z", "campaign.ended", { ending, why, move: "examine" }),
      );
      const ended = await ask("campaign", { key }, "default", root);
      expect(ended.answer.row.ending).toEqual({ ending });
      expect(ended.text.includes(marker)).toBe(false);
      const timeline = await ask("log", { key }, "default", root);
      expect(timeline.answer.rows.at(-1)?.what).toBe(`Campaign ended: ${ending}`);
      expect(timeline.text.includes(marker)).toBe(false);
      expect((await ask("campaign", { key }, "exam", root)).answer.row.ending?.why).toContain(marker);
    }
  });

  test("renders flagged solve endings in both tiers while withholding the reason in the default tier, and names no ending it does not know", async () => {
    const { root, dir } = copy();
    const leak = "flagged-secret-7731";
    const key = `${root.split("/").at(-1) ?? ""}/${fixture.name}`;
    const line = (kind: string, data: JsonObject) =>
      `${JSON.stringify({ at: "2026-09-29T06:00:00.000Z", kind, data })}\n`;
    const started = (solve: string) =>
      line("solve.started", { solve, task: "t-flag", harness: "h-1", condition: "c-1" });
    const unknown = [
      { outcome: "fail", kind: "later" },
      { outcome: "non-result", kind: "broken-harness" },
      { outcome: "later", kind: "provider" },
    ];
    appendFileSync(
      join(dir, "log.jsonl"),
      [
        started("s-open"),
        ...[{ outcome: "flagged", reason: `flagged because ${leak}` }, ...unknown].flatMap((ending, at) => [
          started(`s-flagged-${String(at + 1)}`),
          line("solve.finished", { solve: `s-flagged-${String(at + 1)}`, ending }),
        ]),
      ].join(""),
    );
    for (const id of ["s-open", "s-flagged-2", "s-flagged-3", "s-flagged-4"])
      expect((await ask("solve", { key, id }, "exam", root)).answer.solve.ending).toBeNull();
    const hidden = await ask("solve", { key, id: "s-flagged-1" }, "default", root);
    expect(hidden.answer.solve.ending).toMatchObject({ outcome: "flagged" });
    expect(hidden.text).not.toContain(leak);
    const shown = await ask("solve", { key, id: "s-flagged-1" }, "exam", root);
    expect(shown.answer.solve.ending).toEqual({ outcome: "flagged", reason: `flagged because ${leak}` });
  });

  test("withholds exam.revised rationale in the default tier while showing revision events and checker rows", async () => {
    const { root, dir } = copy();
    const checkMarker = "check-quartz-9191";
    const key = `${root.split("/").at(-1) ?? ""}/${fixture.name}`;
    const line = (at: string, kind: string, data: JsonObject) => `${JSON.stringify({ at, kind, data })}\n`;
    appendFileSync(
      join(dir, "log.jsonl"),
      [
        line("2026-09-29T05:00:00.000Z", "checker.read", {
          checks: "abc123",
          rows: [{ id: "c1" }, { id: "c2" }],
          admitted: [],
          faults: [],
        }),
        line("2026-09-29T05:01:00.000Z", "exam.revised", {
          kind: "repair",
          why: `repaired ${checkMarker} parser bug`,
          draftHash: "abcdef0123456789",
        }),
        line("2026-09-29T05:02:00.000Z", "campaign.ended", {
          ending: "revise",
          why: `repaired ${checkMarker} parser bug`,
          successor: "fixture-rev2",
        }),
      ].join(""),
    );
    const campDefault = await ask("campaign", { key }, "default", root);
    expect(campDefault.answer.row.ending).toEqual({ ending: "revise" });
    expect(campDefault.text.includes(checkMarker)).toBe(false);
    expect(campDefault.answer.nextMove?.why).not.toContain(checkMarker);
    const campExam = await ask("campaign", { key }, "exam", root);
    expect(campExam.answer.row.ending?.why).toContain(checkMarker);

    const logDefault = await ask("log", { key }, "default", root);
    expect(logDefault.text.includes(checkMarker)).toBe(false);
    const whats = logDefault.answer.rows.map(({ what }) => what);
    expect(whats.some((what) => what.includes("Checks read") && what.includes("2 checks"))).toBe(true);
    expect(
      whats.some((what) => what.includes("Exam revised (repair)") && what.includes("abcdef012345")),
    ).toBe(true);
    expect(
      whats.some(
        (what) => what.includes("Campaign ended: revise") && what.includes("successor fixture-rev2"),
      ),
    ).toBe(true);
  });
});

describe("a list read again", () => {
  test("rows a log's append on the next read, and drops a campaign the listing no longer finds", async () => {
    const { root, dir } = copy();
    const event = (at: string, kind: string, data: JsonObject) => `${JSON.stringify({ at, kind, data })}\n`;
    let ahead = 0;
    const clock = () => Date.now() + ahead;
    const names = async () => (await ask("campaigns", {}, "default", root, clock)).answer;
    const before = await names();
    expect(before.campaigns.find(({ name }) => name === fixture.name)?.ending).toBeNull();
    appendFileSync(
      join(dir, "log.jsonl"),
      event("2026-09-30T00:00:00.000Z", "campaign.ended", {
        ending: "operator",
        why: "asked",
        move: "examine",
      }),
    );
    const ended = await names();
    expect(ended.campaigns.find(({ name }) => name === fixture.name)?.ending?.ending).toBe("operator");
    rmSync(join(root, ".ana", "d2", fixture.early), { recursive: true });
    ahead = 5000;
    expect((await names()).campaigns.map(({ name }) => name)).toEqual([fixture.name, fixture.units]);
  });
});

describe("a list read cold", () => {
  test("lets a campaign asked after it be answered first, between the logs it reads", async () => {
    const { root } = copy();
    const key = `${root.split("/").at(-1) ?? ""}/${fixture.name}`;
    const settled: string[] = [];
    const list = ask("campaigns", {}, "default", root).then(() => settled.push("list"));
    const one = ask("campaign", { key }, "default", root).then(({ status }) =>
      settled.push(`campaign ${status}`),
    );
    await Promise.all([list, one]);
    expect(settled).toEqual(["campaign 200", "list"]);
  });
});

describe("what the server cannot read", () => {
  test("reads a log whose last line is torn without that line, and says so", async () => {
    const { root, dir } = copy();
    appendFileSync(join(dir, "log.jsonl"), '{"at":"2026-09-28T16:00:00.000Z","kind":"solve.turn"');
    const { answer } = await ask("campaigns", {}, "default", root);
    expect(answer.campaigns.map(({ name }) => name)).toEqual([fixture.name, fixture.early, fixture.units]);
    expect(answer.issues.map(({ level, message }) => [level, message.split(":")[0]])).toEqual([
      ["warning", "the last line is torn"],
    ]);
  });

  test("lists no row for a log with a line that is no event, and names the log in an error", async () => {
    const { root, dir } = copy();
    appendFileSync(join(dir, "log.jsonl"), "not an event\n");
    const { answer } = await ask("campaigns", {}, "default", root);
    expect(answer.campaigns.map(({ name }) => name)).toEqual([fixture.early, fixture.units]);
    expect(answer.issues).toMatchObject([
      { level: "error", source: `${root.split("/").at(-1) ?? ""}/.ana/d2/fixture/log.jsonl` },
    ]);
  });
});

describe("the harness boundary", () => {
  test("says when a harness's folder is missing, refuses a path into the exam side's copy, and follows no link into it", async () => {
    const { root, dir } = copy();
    const { a, b } = fixture.harnesses;
    rmSync(join(dir, "states", b), { recursive: true });
    symlinkSync(
      join(dir, "states", a, "correctness-model", "expected.json"),
      join(dir, "states", a, "agent", "expected.json"),
    );
    const key = `${root.split("/").at(-1) ?? ""}/fixture`;
    const missing = (await ask("harness", { key, digest: b }, "exam", root)).answer;
    expect([missing.files, missing.issues.map(({ level }) => level)]).toEqual([[], ["error"]]);
    const listed = (await ask("harness", { key, digest: a }, "exam", root)).answer;
    expect(listed.files.map(({ path }) => path)).toEqual(["agent/BUILT_AGENTS.md", "agent/tools-spec.json"]);
    expect(listed.issues.map(({ source }) => source)).toEqual(["agent/expected.json"]);
    for (const path of [
      "agent/expected.json",
      "agent/../correctness-model/expected.json",
      "correctness-model/expected.json",
    ]) {
      const file = (await ask("harness-file", { key, digest: a, path }, "exam", root)).answer;
      expect({ path, value: file.value, refused: file.issues.map(({ level }) => level) }).toEqual({
        path,
        value: null,
        refused: ["error"],
      });
    }
    const unknown = (await ask("harness", { key, digest: "f".repeat(64) }, "exam", root)).answer;
    expect([unknown.files, unknown.issues.map(({ level }) => level)]).toEqual([[], ["error"]]);
  });

  test("follows a link in a harness no further than the campaign's kept harnesses, and never into the exam side's copy", async () => {
    for (const target of ["correctness-model", ".."]) {
      const { root, dir } = copy();
      const { a } = fixture.harnesses;
      const agent = join(dir, "states", a, "agent");
      rmSync(agent, { recursive: true });
      symlinkSync(target, agent);
      const key = `${root.split("/").at(-1) ?? ""}/fixture`;
      const listed = await ask("harness", { key, digest: a }, "default", root);
      for (const path of [
        "agent/expected.json",
        "agent/correctness-model/expected.json",
        `agent/${a}/correctness-model/expected.json`,
      ]) {
        const file = await ask("harness-file", { key, digest: a, path }, "default", root);
        expect({
          target,
          path,
          value: file.answer.value,
          leaked: file.text.includes(MARKERS.hidden),
        }).toEqual({ target, path, value: null, leaked: false });
      }
      const diff = await ask("harness-diff", { key, a: fixture.harnesses.starter, b: a }, "default", root);
      expect({
        target,
        leaked: [listed.text, diff.text].some((text) => text.includes(MARKERS.hidden)),
      }).toEqual({ target, leaked: false });
    }
  });
});

describe("programs kept with a harness", () => {
  test("lists a harness's programs through its .toolchain link, sends a binary with no value, diffs them, and follows no link out of states/", async () => {
    const { root, dir } = copy();
    const { a, b } = fixture.harnesses;
    const states = join(dir, "states");
    for (const [digest, tree, said] of [
      [a, "tree-a", "one"],
      [b, "tree-b", "two"],
    ] as const) {
      mkdirSync(join(states, tree, "bin"), { recursive: true });
      writeFileSync(
        join(states, tree, "bin", "count"),
        `#!/bin/sh\n# count [task.json]\n# Prints ${said}.\necho ${said}\n`,
        { mode: 0o755 },
      );
      writeFileSync(join(states, tree, "bin", "engine"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1]), {
        mode: 0o755,
      });
      symlinkSync(`../${tree}`, join(states, digest, ".toolchain"));
    }
    symlinkSync(tmpdir(), join(states, "tree-b", "bin", "host"));
    mkdirSync(join(states, "tree-b", "correctness-model"));
    writeFileSync(join(states, "tree-b", "correctness-model", "expected.json"), MARKERS.hidden);
    const key = `${root.split("/").at(-1) ?? ""}/${fixture.name}`;
    const listed = await ask("harness", { key, digest: b }, "default", root);
    expect(listed.answer.files.map(({ path }) => path).toSorted()).toEqual([
      ".toolchain/bin/count",
      ".toolchain/bin/engine",
      "agent/BUILT_AGENTS.md",
      "agent/tools-spec.json",
    ]);
    expect(listed.answer.issues.map(({ level, source }) => [level, source])).toEqual([
      ["warning", ".toolchain/bin/host"],
    ]);
    expect(listed.text.includes(MARKERS.hidden)).toBe(false);
    expect(Object.fromEntries(listed.answer.files.map(({ path, about }) => [path, about]))).toEqual({
      ".toolchain/bin/count": "count [task.json]\nPrints two.",
      ".toolchain/bin/engine": null,
      "agent/BUILT_AGENTS.md": null,
      "agent/tools-spec.json": null,
    });
    expect(listed.text.includes(states)).toBe(false);
    const fileAt = async (path: string) =>
      (await ask("harness-file", { key, digest: b, path }, "default", root)).answer;
    const [program, engine] = [await fileAt(".toolchain/bin/count"), await fileAt(".toolchain/bin/engine")];
    expect([program.content, program.value, engine.content, engine.value]).toEqual([
      "text",
      "#!/bin/sh\n# count [task.json]\n# Prints two.\necho two\n",
      "other",
      null,
    ]);
    const diff = (await ask("harness-diff", { key, a, b }, "default", root)).answer;
    expect(diff.files.map(({ path, change }) => [path, change])).toEqual([
      [".toolchain/bin/count", "changed"],
      ["agent/BUILT_AGENTS.md", "changed"],
    ]);
  });
});

describe("where each task and harness stands", () => {
  test("places every held-out task in one place of the draw, as the pool partitions them", async () => {
    const found = campaignsFound({ repo: fixture.root, trees: "directory" }).found.find(
      ({ name }) => name === fixture.name,
    );
    if (found === undefined) throw new Error("the fixture campaign exists");
    const pool = poolOf(read(found.path));
    const { rows } = (await ask("tasks", { key: KEY }, "default")).answer;
    const placed = (place: string) =>
      rows.filter(({ draw }) => draw?.place === place).map(({ version }) => version);
    expect([placed("frontier"), placed("awaitingReview")].map((each) => each.toSorted())).toEqual(
      [pool.frontier, pool.awaitingReview].map((each) => each.toSorted()),
    );
    expect(placed("awaitingReview").length).toBeGreaterThan(0);
    expect(rows.filter(({ state }) => state !== "held").every(({ draw }) => draw === null)).toBe(true);
    const { harnesses } = (await ask("campaign", { key: KEY }, "default")).answer;
    expect(harnesses.map(({ by }) => by).filter((by) => by === "starter")).toEqual(["starter"]);
    expect(harnesses[0]?.by).toBe("starter");
  });

  test("formats checker.admitted on the timeline without exposing evaluator source at default tier", async () => {
    const { root, dir } = copy();
    const secretSource = "SECRET_EVALUATOR_SOURCE_MARKER_991";
    const digest = "e1f2a3b4c5d6e7f8".repeat(4);
    appendFileSync(
      join(dir, "log.jsonl"),
      `${capturedJsonStringify({
        at: "2026-12-19T22:00:00.000Z",
        kind: "checker.admitted",
        data: {
          digest,
          session: "x-1",
          language: "python",
          hidden: "whole",
          checks: [{ id: "check-xlsx", rule: "R1", assertion: "checks workbook" }],
          admitted: ["check-xlsx"],
          faults: [],
          evaluator: secretSource,
        },
      })}\n`,
    );
    const told = {
      "referee.practice": "Practice audit · To builder",
      "campaign.waited": "Waited 1 s for a reset",
      "harness.reverted": "Reverted reference to e1f2a3b4c5d6",
      "harness.imported": "Imported e1f2a3b4c5d6",
    };
    const said = {
      at: "2026-12-19T22:00:01.000Z",
      data: { to: "builder", ms: 1000, for: "a reset", harness: digest },
    };
    for (const kind of Object.keys(told))
      appendFileSync(join(dir, "log.jsonl"), `${capturedJsonStringify({ ...said, kind })}\n`);
    appendFileSync(
      join(dir, "log.jsonl"),
      `${capturedJsonStringify({
        at: "2026-12-19T22:00:02.000Z",
        kind: "referee.practice",
        data: { reader: "practice-g-1-before-2-work", turns: 3, cut: true },
      })}\n${capturedJsonStringify({
        at: "2026-12-19T22:00:03.000Z",
        kind: "referee.batch",
        data: { reviewed: [], repaired: 0, returned: 0, error: "check-quartz failed" },
      })}\n${capturedJsonStringify({
        at: "2026-12-19T22:00:04.000Z",
        kind: "referee.batch",
        data: {
          reviewed: ["v1"],
          repaired: 1,
          returned: 0,
          plainErrors: { "t-1": "PLANTED-PLAIN-ERROR" },
          walled: true,
          error: "session-wall",
        },
      })}\n${capturedJsonStringify({
        at: "2026-12-19T22:00:05.000Z",
        kind: "campaign.move",
        data: { move: "draft", why: "re-auditing the frozen draft: PLANTED-DRAFT-ERROR" },
      })}\n`,
    );
    const key = `${root.split("/").at(-1) ?? ""}/${fixture.name}`;
    const timeline = await ask("log", { key }, "default", root);
    expect(timeline.status).toBe(200);
    expect(timeline.answer.rows.slice(-8).map(({ what }) => what)).toEqual([
      ...Object.values(told),
      "Practice audit · work · before · recheck · 3 turns · cut",
      "New tasks attacked · failed",
      "New tasks attacked · 1 stand · 1 repaired · 0 returned · 1 plain error shown · failed",
      "Move: draft",
    ]);
    const examTimeline = await ask("log", { key }, "exam", root);
    expect(examTimeline.answer.rows.slice(-3).map(({ what }) => what)).toEqual([
      "New tasks attacked · check-quartz failed",
      "New tasks attacked · 1 stand · 1 repaired · 0 returned · 1 plain error shown · session-wall",
      "Move: draft · re-auditing the frozen draft: PLANTED-DRAFT-ERROR",
    ]);
    const row = timeline.answer.rows.find(({ what }) => what === "Task checker admitted");
    expect(row).toBeDefined();
    expect(timeline.text.includes(secretSource)).toBe(false);
    const denied = await ask("event", { key, index: String(row?.index ?? 0) }, "default", root);
    expect(denied.status).toBe(403);
    const allowed = await ask("event", { key, index: String(row?.index ?? 0) }, "exam", root);
    expect(allowed.status).toBe(200);
    expect(allowed.answer.kind).toBe("checker.admitted");
  });

  test("withholds draft nextMove rationale on default tier while exposing it on exam tier", async () => {
    const root = join(scratch, `draft-wall-${String(++copies)}`);
    const name = "draft-wall-run";
    const dir = join(root, ".ana", "d2", name);
    mkdirSync(dir, { recursive: true });
    const leak = "PLANTED-DRAFT-ERROR";
    const opened = logged.find((event) => event.kind === "campaign.opened");
    const drafted = logged.find((event) => event.kind === "exam.drafted");
    expect(opened).toBeDefined();
    expect(drafted).toBeDefined();
    writeFileSync(
      join(dir, "log.jsonl"),
      [
        opened,
        drafted,
        {
          at: "2026-12-19T22:00:02.000Z",
          kind: "referee.draft",
          data: { session: textOf(drafted?.data.session, "d-1"), verdict: "error", error: leak },
        },
      ]
        .map((event) => capturedJsonStringify(event))
        .join("\n")
        .concat("\n"),
    );
    const key = `${root.split("/").at(-1) ?? ""}/${name}`;
    const hidden = await ask("campaign", { key }, "default", root);
    expect(hidden.status).toBe(200);
    expect(hidden.answer.nextMove?.move).toBe("draft");
    expect(hidden.answer.nextMove?.why).not.toContain(leak);
    expect(hidden.answer.nextMove?.line).not.toContain(leak);
    expect(hidden.text).not.toContain(leak);
    const shown = await ask("campaign", { key }, "exam", root);
    expect(shown.status).toBe(200);
    expect(shown.answer.nextMove?.move).toBe("draft");
    expect(shown.answer.nextMove?.why).toContain(leak);
    expect(shown.answer.nextMove?.line).toContain(leak);
  });

  test("never caches a torn tail snapshot across a same-size commit", async () => {
    const { root, dir } = copy();
    const logPath = join(dir, "log.jsonl");
    const key = `${root.split("/").at(-1) ?? ""}/${fixture.name}`;
    const original = await Bun.file(logPath).text();
    const next = `${capturedJsonStringify({
      at: "2026-12-19T22:02:00.000Z",
      kind: "campaign.word",
      data: { word: "note", why: "healed-tail-check" },
    })}\n`;
    const sameLenTorn = `${next.slice(0, -2)}  `;
    expect(Buffer.byteLength(sameLenTorn)).toBe(Buffer.byteLength(next));
    writeFileSync(logPath, `${original}${sameLenTorn}`);
    const tornList = await ask("campaigns", {}, "default", root);
    expect(tornList.answer.issues.some(({ message }) => message.includes("last line is torn"))).toBe(true);
    const torn = await ask("log", { key }, "default", root);
    expect(torn.answer.issues.some(({ message }) => message.includes("last line is torn"))).toBe(true);
    writeFileSync(logPath, `${original}${next}`);
    const healedList = await ask("campaigns", {}, "default", root);
    expect(healedList.answer.issues).toEqual([]);
    const healed = await ask("log", { key }, "default", root);
    expect(healed.answer.issues).toEqual([]);
    expect(healed.answer.rows.length).toBe(torn.answer.rows.length + 1);
  });
});
