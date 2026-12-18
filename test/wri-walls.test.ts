import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import type { JsonValue } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { BEFORE_SUBMIT } from "../src/tools/answer.ts";
import { catalogueText, lanesOf, ownersOf } from "../tools/wri/findings.ts";
import { readerOutput, READERS, sourceOf } from "../tools/wri/derive.ts";
import { type Trigger, TRIGGERS } from "../tools/wri/folds.ts";
import { type Campaign, lanePrompt, ROWS, selected, sharedPrompt } from "../tools/wri/investigation.ts";
import { overview } from "../tools/wri/read.ts";
import { domainReadinessOf } from "../tools/wri/trajectory.ts";
import { analyzeRegressions, formatRegressionReport } from "../tools/wri/regressions.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";

type Secret = (tag: string) => string;
const PUBLIC = /^ {2}public: .*$/gmu;
const DIGEST = /digest [0-9a-f]{12}/gu;
const ALLOWED = new Map([
  ["tasks", (text: string) => text.replaceAll(PUBLIC, "  public: <input>")],
  ["drafted", (text: string) => text.replaceAll(DIGEST, "digest <digest>")],
]);

const REPO = join(import.meta.dir, "..");
const base = mkdtempSync(join(tmpdir(), "wri-walls-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const catalogue = catalogueText();
const lanes = lanesOf(catalogue);
const owners = ownersOf(catalogue);
const rotated = (text: string) =>
  text
    .split(" ")
    .map((word) =>
      /\d/u.test(word)
        ? word
        : word.replaceAll(/[a-z]/gu, (letter) =>
            String.fromCodePoint((((letter.codePointAt(0) ?? 97) - 84) % 26) + 97),
          ),
    )
    .join(" ");
const SECRETS: readonly [Secret, Secret] = [(tag) => `CANARY ${tag}`, (tag) => `XQZPWM ${rotated(tag)}`];

async function derived(secret: (tag: string) => string, at: string) {
  const dir = join(base, at);
  mkdirSync(join(dir, "camp"), { recursive: true });
  for (const digest of ["hc", "hb"]) {
    const binDir = join(dir, "camp", "states", digest, ".toolchain", "bin");
    const hooksDir = join(dir, "camp", "states", digest, ".toolchain", "hooks");
    const docsDir = join(dir, "camp", "states", digest, ".toolchain", "docs");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(hooksDir, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    for (const name of ["solve.py", "unused-bin"]) {
      const bin = join(binDir, name);
      writeFileSync(bin, `#!/bin/sh\n# ${secret(`bin ${name}`)}\n`);
      chmodSync(bin, 0o755);
    }
    const hook = join(hooksDir, "before_submit");
    writeFileSync(hook, `#!/bin/sh\necho "${secret("hook script")}"\n`);
    chmodSync(hook, 0o755);
    writeFileSync(join(docsDir, "guide.md"), `${secret("doc body")}\n`);
  }
  const events = wriCampaign(secret).map((event) =>
    event.kind === "solve.call" && event.data.tool === "submit"
      ? {
          ...event,
          data: {
            ...event.data,
            text: `${BEFORE_SUBMIT.nudgePrefix} (check 1 of 2):\n${secret("hook feedback")}`,
          },
        }
      : event,
  );
  const log = join(dir, "camp", "log.jsonl");
  writeFileSync(log, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const out: Record<string, string> = {};
  for (const reader of READERS) {
    out[reader.name] = (await readerOutput(reader, sourceOf(log, REPO))).text.replaceAll(dir, "<dir>");
  }
  return out;
}

const shared = (orientation: string, moved: string, read: string) =>
  [
    `## Orientation\n\n${orientation}`,
    `## The moved variable and prior state\n\n${moved}`,
    `## Already read by the primary\n\n${read}`,
    "## Campaigns under review\n\nbuffer-a, read whole",
    "## Hard rules\n\n- quote nothing",
  ].join("\n\n");

const campaigns = (secret: (tag: string) => string, extra: readonly Trigger[] = []): Campaign[] => {
  const { rows, triggers } = overview(wriCampaign(secret));
  return [{ name: "buffer-a", log: "/a/log.jsonl", overview: { rows, triggers: [...triggers, ...extra] } }];
};
const parts = (secret: (tag: string) => string, text: string, extra: readonly Trigger[] = []) => ({
  shared: text,
  campaigns: campaigns(secret, extra),
  catalogue,
  owners,
  report: "/r/report.md",
  common: "/r/shared.md",
});

describe("the no-quote wall", () => {
  it("writes every derived file byte for byte alike, whatever the log's hidden values and texts", async () => {
    const [one, two] = [await derived(SECRETS[0], "one"), await derived(SECRETS[1], "two")];
    expect(Object.keys(one).length).toBeGreaterThan(20);
    expect(one.calls).toContain("toolset:");
    expect(one.calls).toContain("before_submit: present (nudged");
    expect(one.tasks).toContain("CANARY statement");
    expect(two.tasks).not.toEqual(one.tasks);
    expect(new Set(one.tasks?.match(/CANARY \w+/gu))).toEqual(new Set(["CANARY statement"]));
    for (const name of Object.keys(one)) {
      const [first, second] = [one[name], two[name]].map((text) =>
        text === undefined ? text : (ALLOWED.get(name)?.(text) ?? text),
      );
      expect({ name, text: second }).toEqual({ name, text: first });
      expect(first).not.toContain("CANARY");
    }
  }, 60_000);

  it("builds the shared prompt and every lane's prompt byte for byte alike", () => {
    const text = shared("Why the step.", "the gap floor", "nothing yet");
    const [one, two] = SECRETS.map((secret) => [
      sharedPrompt(parts(secret, text)),
      ...lanes.map((each) => lanePrompt({ ...parts(secret, text), lane: each })),
    ]);
    expect(two).toEqual(one);
    expect(one?.join("\n")).not.toContain("CANARY");
    expect(one?.[0]).toContain("## Core rules\n");
    expect(one?.[0]).not.toMatch(/## Core rules\n\s*## /u);
  });

  it("renders scored external benchmark regression joins byte for byte alike without leaking log secrets", () => {
    const store = join(base, "bench-wall");
    const put = (file: string, value: JsonValue) => {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, `${JSON.stringify(value)}\n`);
    };
    put(join(store, "judged", "pi-hd", "soc__t1.json"), {
      arm: "pi-hd",
      task: "soc/t1",
      label: "pi-hd__soc__t1",
      harness: "hd",
      runtime: "pi-durable",
      points: 20,
      total: 50,
      cut: [],
      build: { of: "buffer-a", usd: 0 },
    });
    put(join(store, "judged", "base-pi-hd", "soc__t1.json"), {
      arm: "base-pi-hd",
      task: "soc/t1",
      label: "base-pi-hd__soc__t1",
      harness: "",
      runtime: "pi-durable",
      points: 45,
      total: 50,
      cut: [],
      build: { of: "base", usd: 0 },
    });
    put(join(store, "trees", "pi-hd", "export.json"), { harness: "hd", mode: "pi", campaign: "buffer-a" });
    put(join(store, "trees", "pi-hd.build.json"), { of: "buffer-a", usd: 0 });
    put(join(store, "trees", "base-pi-hd", "export.json"), { harness: "", mode: "pi", campaign: null });
    put(join(store, "trees", "base-pi-hd.build.json"), { of: "base", usd: 0 });
    put(join(store, "dataset", "soc", "t1", "eval_result", "eval_pi-hd__soc__t1", "judge_judge.json"), {
      rubrics: [{ index: 0, weight: 10, result: { passed: false, criteria_passed: 1, criteria_count: 3 } }],
    });
    const trajDir = join(store, "dataset", "soc", "t1", "model_traj", "pi-hd__soc__t1");
    mkdirSync(trajDir, { recursive: true });
    writeFileSync(
      join(trajDir, "attempt1.jsonl"),
      `${JSON.stringify({ kind: "solve.call", data: { tool: "bash", args: { command: "helper-tool run" } } })}\n`,
    );
    const campDir = join(base, "camp-wall");
    mkdirSync(join(campDir, "states", "hd", ".toolchain", "bin"), { recursive: true });
    writeFileSync(join(campDir, "states", "hd", ".toolchain", "bin", "helper-tool"), "#!/bin/sh\n");

    const [first, second] = SECRETS.map((secret) => {
      const events = [
        ...wriCampaign(secret),
        {
          at: "2026-01-01T00:05:00Z",
          kind: "comparison.started" as const,
          data: { session: "c-starter", old: "hd", fresh: "hbase", starter: "hbase", tasks: ["t1"] },
        },
        {
          at: "2026-01-01T00:06:00Z",
          kind: "comparison.reported" as const,
          data: {
            session: "c-starter",
            old: "hd",
            fresh: "hbase",
            starter: "hbase",
            reading: "no-step",
            scored: { differences: Array.from({ length: 8 }, () => -1000) },
            level: 0.02,
          },
        },
      ];
      const ready = domainReadinessOf({
        campaign: "buffer-a",
        log: join(campDir, "log.jsonl"),
        events,
        repo: REPO,
        benches: [],
        storeOverride: store,
        extensionsRoot: join(base, "no-ext"),
      });
      const report = analyzeRegressions(ready, events, campDir);
      expect(report.status).toBe("scored");
      return formatRegressionReport(report);
    });
    expect(second).toEqual(first);
    expect(first).toContain("pi-hd (builtSolver");
    expect(first).toContain("helper-tool:");
    expect(first).not.toContain("CANARY");
  });
});

describe("the isolated-lane wall", () => {
  const synthIsolated = {
    number: 21,
    title: "Isolated check",
    label: "exam",
    importance: 0.1,
    standing: false,
    isolated: true,
    blind: false,
    sideBySide: false,
    body: "Synthetic isolated lane.",
  };
  const synthBlind = {
    number: 22,
    title: "Blind check",
    label: "harness",
    importance: 0.1,
    standing: true,
    isolated: false,
    blind: true,
    sideBySide: false,
    body: "Synthetic blind lane.",
  };
  const ISOLATED = [synthIsolated];
  const BLIND = [synthBlind];
  const extended = [...lanes, synthIsolated, synthBlind];
  const other: Trigger = { lane: 2, name: "RULINGS REFUSED", detail: "LEAD 3 of 3" };

  it("shows each observed trigger and its reader only in the owning lane, with no idle inventory", () => {
    const input = parts(SECRETS[0], shared("What changed?", "none", "nothing"));
    // SAFETY: TRIGGERS is built exclusively from the closed list of trigger names.
    const names = Object.keys(TRIGGERS) as Trigger["name"][];
    const all = names.map((name, index) => ({
      name,
      lane: TRIGGERS[name],
      detail: `probe-${String(index)}.`,
    }));
    const prompts = (events: readonly Trigger[]) =>
      lanes.map((lane) =>
        lanePrompt({
          ...input,
          lane,
          derived: "available",
          campaigns: input.campaigns.map((campaign) => ({
            ...campaign,
            overview: { rows: [], triggers: events },
          })),
        }),
      );
    const quiet = prompts([]).join("\n");
    const active = prompts(all);
    for (const { name, lane, detail } of all) {
      expect(quiet).not.toContain(`\`${name}\``);
      const reader = ROWS[name];
      const line = `${name} (lane ${String(lane)})${reader === undefined ? "" : ` [${reader}.txt]`}: ${detail}`;
      expect(active.filter((prompt) => prompt.includes(detail))).toHaveLength(1);
      expect(active[lanes.findIndex((item) => item.number === lane)]).toContain(line);
    }
  });

  it("gives a lane that runs alone or grades blind the same prompt, whatever leads the others are given", () => {
    const plain = parts(SECRETS[0], shared("Why the step.", "the gap floor", "nothing yet"));
    const asked =
      "## Operator questions\n\n| id | lanes | question |\n| --- | --- | --- |\n| Q1 | 21, 4, 22 | LEAD asked |";
    const leading = parts(
      SECRETS[1],
      `${shared("LEAD the Builder won", "LEAD the level moved", "LEAD read")}\n\n${asked}`,
      [other],
    );
    const led = (number: number) => ({
      ...leading,
      campaigns: leading.campaigns.map((campaign) => {
        const triggers = campaign.overview.triggers.map((trigger) =>
          trigger.lane === number ? trigger : { ...trigger, detail: `LEAD ${trigger.detail}` },
        );
        return { ...campaign, overview: { ...campaign.overview, triggers } };
      }),
    });
    for (const each of [...ISOLATED, ...BLIND]) {
      const prompt = lanePrompt({ ...plain, lane: each });
      expect({ lane: each.number, prompt: lanePrompt({ ...led(each.number), lane: each }) }).toEqual({
        lane: each.number,
        prompt,
      });
      expect(prompt).toContain("buffer-a, read whole");
      expect(prompt).toContain("quote nothing");
      expect(prompt).not.toContain("Why the step.");
      expect(prompt).not.toContain("the gap floor");
    }
    expect(sharedPrompt(leading)).toContain("LEAD the Builder won");
    expect(sharedPrompt(leading)).toContain("LEAD 3 of 3");
    expect(sharedPrompt(led(21))).toContain("REFUSED UNREAD (lane 2): LEAD ");
    const open = lanes.find(({ number }) => number === 4);
    expect(open === undefined ? "" : lanePrompt({ ...leading, lane: open })).toContain(
      "| Q1 | 21, 4, 22 | LEAD asked |",
    );
  });

  it("gives an isolated lane the campaign's rows and its own trigger, and a blind lane neither", () => {
    const fired = campaigns(SECRETS[0])[0]?.overview.triggers ?? [];
    const plain = parts(SECRETS[0], shared("o", "m", "r"), [
      { lane: synthIsolated.number, name: "FAILS ON ONE CHECK", detail: "2 of 2" },
    ]);
    for (const each of ISOLATED) {
      const prompt = lanePrompt({ ...plain, lane: each });
      expect(prompt).toContain("A. campaign and log");
      expect(prompt).toContain(`FAILS ON ONE CHECK (lane ${String(each.number)})`);
      for (const trigger of fired) {
        expect(prompt).not.toContain(`${trigger.name} (lane ${String(trigger.lane)})`);
      }
    }
    for (const each of BLIND) {
      const prompt = lanePrompt({ ...plain, lane: each });
      expect(prompt).not.toContain("A. campaign and log");
      for (const trigger of fired) expect(prompt).not.toContain(`${trigger.name} (lane`);
    }
  });

  it("opens an isolated lane only on its trigger, and never among the lanes a build opens by default", () => {
    for (const isolated of ISOLATED) {
      const fired: Trigger[] = [{ lane: isolated.number, name: "FAILS ON ONE CHECK", detail: "2 of 2" }];
      expect(() => selected(extended, [], [isolated.number])).toThrow(
        `lane ${String(isolated.number)} runs only on its trigger, and the log fired none`,
      );
      expect(selected(extended, fired, [isolated.number]).isolated).toEqual([isolated]);
      const opened = selected(extended, fired, null);
      expect(opened.open.some(({ isolated: alone }) => alone)).toBe(false);
      expect(opened.isolated).toEqual([]);
      expect(opened.waiting).toEqual([isolated]);
    }
  });
});
