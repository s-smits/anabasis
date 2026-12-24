import { recordCondition, settingId } from "../src/kernel/solves.ts";
import { afterAll, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { hold, release } from "../src/meta/subprocess.ts";
import { append, eventsOf, read } from "../src/kernel/log.ts";
import { auditPractice } from "../src/audit/draft-audit.ts";
import { text, tool } from "../src/tools/answer.ts";
import { Type } from "typebox";
import { DEFAULT_LEVEL, SCREEN_TASKS, sizeLines } from "../src/kernel/compare.ts";
import { latestBuilt, promoted, publicDraw } from "../src/kernel/reports.ts";
import { taskSets, taskVersion } from "../src/kernel/task.ts";
import { GUIDE_FILE, TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { fixtureDraft, fixtureTasks, layOutDraft, layOutPack } from "./helpers/fixture-pack.ts";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { errorMessage, runtimeProcess } from "../src/meta/process.ts";
import { dirname, join, resolve } from "../src/meta/path.ts";
import { isString, type JsonObject } from "../src/meta/json-shape.ts";
import { openHarness } from "../src/harness/programs.ts";
import { JUDGE_PAIR_PRIOR_DOLLARS, refusals, Refused, stopRule } from "../src/campaign/admission.ts";
import {
  codeOf,
  FOLLOWED,
  openCampaign,
  resolveCheckpoint,
  settingAsked,
  starter,
  treeFault,
} from "../tools/campaign/campaign.ts";
import { gitText } from "../src/meta/git.ts";
import { checkpointCommand } from "../tools/campaign/checkpoint.ts";
import { importCommand } from "../tools/campaign/import.ts";
import { prepareCommand, runPrepare, ungated } from "../tools/campaign/prepare.ts";
import { promoteCommand } from "../tools/campaign/promote.ts";
import {
  capNamed,
  COMPARISON_OPTIONS,
  packaged,
  refereeNamed,
  runCheckpoint,
  SESSION_OPTIONS,
} from "../tools/campaign/round.ts";
import { scoredSet } from "../src/campaign/round.ts";
import { contractHash, publicContractHash } from "../src/kernel/contract.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { condition as testCondition } from "./helpers/examiner-seat.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { sessionCommand } from "../tools/campaign/session.ts";
import { lay } from "./helpers/lay.ts";

const REPO = resolve(import.meta.dir, "..");
const FIXTURE = new URL("./fixtures/harness-min", import.meta.url).pathname;
const NAME = `test-${String(runtimeProcess.pid)}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-campaign-")));
const ARGS = { name: NAME };
const SERVED = "claude/claude-opus-5-5";
const FRESH = `${NAME}-fresh`;
const STARTER_DRAW = `${NAME}-starter-draw`;
const FRESH_INC = `${NAME}-fresh-inc`;
const PROVEN = `${NAME}-proven`;
const UNPROVEN = `${NAME}-unproven`;
const UNRECORDED = `${NAME}-unrecorded`;
const TASKS = fixtureTasks(7);
const PACK = ["--name", NAME];
const folderOf = (name: string) => join(REPO, ".ana", "d2", name);
for (const name of [FRESH, UNRECORDED]) layOutPack(folderOf(name), TASKS, 1);

setDefaultTimeout(60_000);

async function said(command: (args: readonly string[]) => Promise<number>, args: readonly string[]) {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(line);
  });
  try {
    await command(args);
  } catch (error) {
    lines.push(errorMessage(error));
  } finally {
    log.mockRestore();
  }
  return lines.join("\n");
}

const rehearsal =
  (seen: (opened: Awaited<ReturnType<typeof openCampaign>>, given: { readonly reference: string }) => void) =>
  (opened: Awaited<ReturnType<typeof openCampaign>>, given: { readonly reference: string }) => {
    seen(opened, given);
    return { builder: null, setting: "s", solve: () => Promise.reject(new Error("no solve is asked for")) };
  };

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  for (const name of [NAME, FRESH, STARTER_DRAW, FRESH_INC, PROVEN, UNPROVEN, UNRECORDED]) {
    rmSync(folderOf(name), { recursive: true, force: true });
  }
});

describe("the code a solve's condition records", () => {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "ana-code-of-")));
  afterAll(() => rmSync(tree, { recursive: true, force: true }));
  const pinned = { typebox: "1.3.27", "cross-spawn": "7.0.6" };
  const lock = {
    workspaces: { "": { name: "a", dependencies: pinned, devDependencies: { oxlint: "1.0.0" } } },
    packages: {
      typebox: ["typebox@1.3.27", "", {}, "sha512-a"],
      "cross-spawn": ["cross-spawn@7.0.6", "", { dependencies: { which: "^2.0.1" } }, "sha512-b"],
      "cross-spawn/which": ["which@2.0.2", "", {}, "sha512-c"],
      oxlint: ["oxlint@1.0.0", "", { dependencies: { which: "^1.0.0" } }, "sha512-d"],
      which: ["which@1.3.1", "", {}, "sha512-e"],
    },
  };
  for (const part of ["src", "vendor"]) mkdirSync(join(tree, part));
  lay(tree, {
    "src/a.ts": "export const a = 1;\n",
    "package.json": JSON.stringify({ dependencies: pinned }),
  });
  const hostWith = (packages: Record<string, readonly (string | JsonObject)[]>) => {
    writeFileSync(
      join(tree, "bun.lock"),
      JSON.stringify({ ...lock, packages: { ...lock.packages, ...packages } }),
    );
    return codeOf(tree).host;
  };

  it("moves with a production package the lockfile resolves, and not with a dev tool's or a document", () => {
    const host = hostWith({});
    expect(hostWith({ typebox: ["typebox@1.3.28", "", {}, "sha512-f"] })).not.toBe(host);
    expect(hostWith({ "cross-spawn/which": ["which@2.0.3", "", {}, "sha512-g"] })).not.toBe(host);
    expect(
      hostWith({ oxlint: ["oxlint@1.0.1", "", { dependencies: { which: "^1.0.0" } }, "sha512-h"] }),
    ).toBe(host);
    expect(hostWith({ which: ["which@1.3.2", "", {}, "sha512-i"] })).toBe(host);
    hostWith({});
    lay(tree, { "docs/plan.md": "a row\n" });
    expect(codeOf(tree).host).toBe(host);
  });

  it("moves when command code that executes a campaign changes, and not for a reader's or a development tool's", () => {
    for (const [part, moves] of [
      ["tools/campaign", true],
      ["tools/eval", true],
      ["tools/runs", false],
      ["tools/wri", false],
      ["tools/oxlint", false],
      ["tools/loc", false],
      ["tools/runtime", false],
    ] as const) {
      mkdirSync(join(tree, part), { recursive: true });
      const file = join(tree, part, "command.ts");
      writeFileSync(file, "export const a = 1;\n");
      const { host } = codeOf(tree);
      writeFileSync(file, "export const a = 2;\n");
      expect(codeOf(tree).host !== host).toBe(moves);
    }
  });
});

describe("the trees a paid seat refuses", () => {
  const trees = realpathSync(mkdtempSync(join(tmpdir(), "ana-tree-fault-")));
  afterAll(() => rmSync(trees, { recursive: true, force: true }));
  const main = join(trees, "main");
  const own = join(trees, "own");
  const followed = join(trees, "followed");
  const loose = join(trees, "loose");
  mkdirSync(main);
  mkdirSync(loose);
  gitText(main, "init", "-q");
  gitText(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c");
  for (const tree of [own, followed]) gitText(main, "worktree", "add", "-q", "--detach", tree, "HEAD");
  writeFileSync(join(gitText(followed, "rev-parse", "--path-format=absolute", "--git-dir"), FOLLOWED), "");

  it("refuses a main worktree and a marked one, and runs in a worktree of its own or outside git", () => {
    expect(treeFault(main)).toContain("main worktree");
    expect(treeFault(followed)).toContain(FOLLOWED);
    expect(treeFault(own)).toBeNull();
    expect(treeFault(loose)).toBeNull();
  });
});

describe("a campaign", () => {
  const prepare = async (...more: string[]) => said(prepareCommand, [...PACK, "--practice", "2", ...more]);
  beforeEach(() => {
    rmSync(folderOf(NAME), { recursive: true, force: true });
    layOutPack(folderOf(NAME), TASKS, 1);
  });

  it("opens over its drafted exam, takes the draft's tasks in at their gate, and releases practice once", async () => {
    const campaign = await openCampaign(ARGS);
    expect(campaign.contract.rules).toMatchObject([
      { id: "R1", statement: "The answer is the base times six." },
    ]);
    expect(campaign.test).toMatchObject({ effort: "medium", side: "test" });
    expect(campaign.test.model.id).toBe("claude-opus-5-5");
    expect(campaign.log.startsWith(join(REPO, ".ana", "d2", NAME))).toBe(true);
    expect(read(campaign.log).map(({ kind }) => kind)).toEqual(["campaign.opened", "exam.drafted"]);
    expect(readFileSync(join(dirname(campaign.log), "package.json"), "utf8")).toBe("{}\n");

    const seated = async () => campaign.seat(root, new AbortController().signal).getProviders().length > 0;
    const fault = treeFault(REPO);
    await (fault === null ? expect(seated()).resolves.toBe(true) : expect(seated()).rejects.toThrow(fault));

    const packageOf = packaged(campaign);
    const written = { taskId: "x-1-001", family: "fixture", publicInput: { base: 40 }, hidden: { seed: 1 } };
    const extra = taskVersion(campaign.pack(written));
    append(campaign.log, "task.proposed", {
      version: extra,
      taskId: written.taskId,
      session: "x-1",
      task: written,
    });
    append(campaign.log, "task.gate", { version: extra, gate: 1, outcome: "passed" });

    const versions = TASKS.map((task) => taskVersion(campaign.pack(task)));
    for (const cut of TASKS.slice(3, 4)) {
      const { taskId, family } = cut;
      append(campaign.log, "task.proposed", { version: taskVersion(campaign.pack(cut)), taskId, family });
    }
    expect(ungated(campaign, read(campaign.log)).map((task) => task.taskId)).toEqual(
      TASKS.map((task) => task.taskId),
    );
    const summary = ["6 held out, 2 released for practice", ...sizeLines(6, DEFAULT_LEVEL)].join("\n");
    const [proposed, ...lines] = (await prepare()).split("\n");
    expect(proposed).toBe("7 of the pack's tasks proposed: 7 held out, 0 refused");
    expect(lines[0]).toBe(
      `${TASKS[0]?.taskId ?? ""}: an accepted answer passes today's verifier, so a valid answer to it is on record`,
    );
    expect(
      lines.slice(1, 3).every((line) => line.endsWith(": released for practice, and never scored")),
    ).toBe(true);
    expect(lines.slice(3).join("\n")).toBe(summary);
    const sets = taskSets(read(campaign.log));
    expect([sets.held.length, sets.released.length]).toEqual([6, 2]);
    expect([...sets.held, ...sets.released].toSorted()).toEqual([...versions, extra].toSorted());
    const packages = campaign.packages();
    expect(packages.get(extra)).toMatchObject({ taskId: "x-1-001", hidden: { seed: 1 }, ruleIds: ["R1"] });
    expect(versions.every((version) => packages.has(version))).toBe(true);
    expect(packageOf(extra)).toMatchObject({ taskId: "x-1-001" });
    const { pair, auditor } = campaign.reviewers(campaign.reader(campaign.test.model, "medium"));
    await expect(auditor("s-none", packageOf(extra), new AbortController().signal)).rejects.toThrow("s-none");
    const unsolved = { comparison: "g-1", first: "s-none", second: "s-none" };
    await expect(pair(packageOf(extra), unsolved, new AbortController().signal)).rejects.toThrow("s-none");
    const events = read(campaign.log).length;
    expect(await prepare()).toBe(summary);
    expect(read(campaign.log)).toHaveLength(events);
    expect(await prepare("--target", "3")).toBe(
      ["6 held out, 2 released for practice", ...sizeLines(3, DEFAULT_LEVEL)].join("\n"),
    );
  });

  it("lets each critic go on in its own Claude conversation, review after review", async () => {
    const campaign = await openCampaign(ARGS);
    const executable = join(root, "claude");
    const fake = join(import.meta.dir, "fixtures", "fake-claude-cli.ts");
    writeFileSync(executable, `#!/bin/sh\nexec '${runtimeProcess.execPath}' '${fake}' "$@"\n`, {
      mode: 0o755,
    });
    const found = Bun.resolveSync;
    const swapped = spyOn(Bun, "resolveSync").mockImplementation((id, from) =>
      id.endsWith("/claude") ? executable : found(id, from),
    );
    const token = Bun.env.CLAUDE_CODE_OAUTH_TOKEN;
    Bun.env.CLAUDE_CODE_OAUTH_TOKEN = "token";
    const dir = join(root, "critics");
    lay(dir, { "log.jsonl": "", "shared/contract.json": "{}", "states/a/HARNESS.md": "a" });
    const log = join(dir, "log.jsonl");
    const { practiceReviewer } = campaign.reviewers(campaign.reader(campaign.test.model, "medium"));
    const sid = "11111111-2222-3333-4444-555555555555";
    const homes: string[] = [];
    try {
      for (const last of [null, "g-1", "g-2"])
        await auditPractice({
          log,
          repoRoot: REPO,
          tasks: [],
          sharedDir: join(dir, "shared"),
          contract: { objective: { quantity: "score", direction: "higher" } },
          place: "before",
          last,
          old: "a",
          fresh: "a",
          trace: () =>
            tool({
              name: "read_trace",
              description: "Read a trace.",
              parameters: Type.Object({}),
              execute: async () => text("none"),
            }),
          signal: new AbortController().signal,
          reviewer: {
            ...practiceReviewer,
            models: (home, shutdown, cwd, id) => {
              const uuid = `${id ?? ""}-${String(homes.push(home))}`;
              const content = [{ type: "text", text: "No further findings." }];
              const reply = {
                type: "assistant",
                uuid,
                sessionId: sid,
                message: { id: uuid, model: "claude-opus-5-5", content, usage: {} },
              };
              const stream = (type: string, delta?: JsonObject) =>
                JSON.stringify({ type: "stream_event", session_id: sid, event: { type, delta, usage: {} } });
              lay(home, {
                "replay.jsonl": [
                  JSON.stringify({ ...reply, parent_tool_use_id: null, session_id: sid }),
                  stream("message_delta", { stop_reason: "end_turn" }),
                  stream("message_stop"),
                  JSON.stringify({
                    type: "result",
                    subtype: "success",
                    is_error: false,
                    session_id: sid,
                    modelUsage: {},
                    total_cost_usd: 0,
                  }),
                  "",
                ].join("\n"),
                "delayed.jsonl": `${JSON.stringify(reply)}\n`,
              });
              return practiceReviewer.models(home, shutdown, cwd, id);
            },
          },
        });
    } finally {
      swapped.mockRestore();
      if (token === undefined) delete Bun.env.CLAUDE_CODE_OAUTH_TOKEN;
      else Bun.env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
    const notes = eventsOf(read(log), "referee.practice").map(({ event }) => event.data);
    const fault = treeFault(REPO);
    expect(notes.map(({ crash, turns }) => [crash, turns])).toEqual(
      Array.from({ length: 6 }, () => [fault, fault === null ? 1 : 0]),
    );
  });

  it("requires a unique active version outside unfinished draws before applying any operator labels", async () => {
    const campaign = await openCampaign(ARGS);
    const log = join(root, "infeasible.jsonl");
    const issue = (...ids: string[]) =>
      runPrepare({ campaign: { ...campaign, log, tasks: [] }, practice: 0, level: 0.02, infeasible: ids });
    for (const [taskId, version] of [
      ["dynamic", "v1"],
      ["dynamic", "v2"],
      ["other", "v3"],
    ] as const) {
      append(log, "task.proposed", {
        version,
        taskId,
        session: "x-1",
        task: { taskId, family: "family", publicInput: {}, hidden: null },
      });
      append(log, "task.gate", { version, gate: 1, outcome: "passed" });
    }
    await expect(issue("other", "dynamic")).rejects.toThrow("multiple held versions");
    expect(taskSets(read(log)).held).toHaveLength(3);
    append(log, "comparison.started", {
      session: "legacy",
      tasks: ["v1"],
      old: "ref",
      fresh: "new",
      ladder: true,
    });
    await issue("v1");
    append(log, "comparison.started", { session: "g", tasks: ["v2"], old: "ref", fresh: "new" });
    await expect(issue("other", "dynamic")).rejects.toThrow("unfinished comparison");
    await runPrepare({ campaign: { ...campaign, log, tasks: [] }, practice: 1, level: 0.02 });
    expect(taskSets(read(log)).released).toEqual([]);
    expect(taskSets(read(log)).held).toHaveLength(2);
    append(log, "comparison.reported", { session: "g", reading: "no-step", old: "ref", fresh: "new" });
    const lock = join(dirname(log), "campaign.lock");
    expect(hold(lock)).toBe(true);
    try {
      await expect(issue("dynamic")).rejects.toThrow("already held");
    } finally {
      release(lock);
    }
    await issue("dynamic");
    expect(taskSets(read(log)).held).toEqual(["v3"]);
  });

  it("releases every opening example, nothing while a pair is frozen or solving, and the whole of a reported exam that measured nothing", async () => {
    const campaign = await openCampaign(ARGS);
    const pair = { harness: "new", incumbent: "ref" };
    const reported = { session: "g", reading: "no-step", old: "ref", fresh: "new" };
    const steps = [
      ["opening examples", 3, [], ["a", "b", "c"]],
      ["practice switched off", 0, [], []],
      ["a frozen pair", 3, [["build.checkpoint", pair]], []],
      [
        "a reported pair",
        3,
        [
          ["build.checkpoint", pair],
          ["comparison.reported", reported],
        ],
        ["a", "b", "c"],
      ],
      ["an unfinished draw", 3, [["comparison.started", { ...reported, tasks: ["a"] }]], []],
    ] as const;
    for (const [name, practice, after, released] of steps) {
      const log = join(root, `never-counts-${name.replaceAll(" ", "-")}.jsonl`);
      append(log, "campaign.opened", { freshIncumbent: true, starter: "ref" });
      for (const version of ["a", "b", "c"]) {
        const task = { taskId: version, family: `family ${version}`, publicInput: {}, hidden: null };
        append(log, "task.proposed", { version, taskId: version, session: "x-1", task });
        append(log, "task.gate", { version, gate: 1, outcome: "passed" });
      }
      for (const [kind, data] of after) append(log, kind, data);
      await runPrepare({ campaign: { ...campaign, log, tasks: [] }, practice, level: 0.02 });
      expect([name, taskSets(read(log)).released]).toEqual([name, [...released]]);
    }
  });

  it("takes a person's label of a held-out task as infeasible, and refuses it", async () => {
    const campaign = await openCampaign(ARGS);
    await prepare();
    const packages = campaign.packages();
    const [gone = ""] = taskSets(read(campaign.log)).held;
    const idOf = (version: string) => packages.get(version)?.taskId ?? "";
    const told = await prepare("--infeasible", idOf(gone), "--note", "no member carries it");
    expect(told).toStartWith(`${idOf(gone)}: refused as infeasible\n4 held out, 2 released`);
    const sets = taskSets(read(campaign.log));
    expect(sets.states.get(gone)).toBe("refused");
    expect(
      read(campaign.log).filter(({ kind, data }) => kind === "task.state" && "reason" in data),
    ).toMatchObject([
      {
        data: {
          version: gone,
          state: "refused",
          reason: "a person read the task as infeasible: no member carries it",
        },
      },
    ]);
    expect(await prepare("--practice", "4", "--infeasible", idOf(gone))).toContain("is no held-out task");
    expect(taskSets(read(campaign.log)).released).toHaveLength(2);
    expect(await prepare("--infeasible", idOf(sets.released[0] ?? ""))).toContain("is no held-out task");
    expect(await prepare("--infeasible", "t-99")).toContain("t-99 is no held-out task of this campaign");
  });

  it("starts from the Starter Built Harness, and keeps it and the latest a session left, each by name", async () => {
    const campaign = await openCampaign(ARGS);
    const least = await starter(campaign);
    const opened = await openHarness(least.dir);
    expect(least).toEqual({ dir: join(campaign.states, opened.digest), digest: opened.digest });
    expect(opened.guide).toBeNull();
    expect(opened.presets).toEqual(["read", "bash", "edit", "write"]);
    expect(opened.toolTree).toBeNull();
    expect(await starter(campaign)).toEqual(least);
    expect(readdirSync(campaign.states)).toEqual([least.digest]);
    expect(await resolveCheckpoint(campaign, "--reference", "starter")).toEqual(least);
    expect(await resolveCheckpoint(campaign, "--parent", "latest")).toEqual(least);
    expect(COMPARISON_OPTIONS.reference.default).toBe("promoted");
    expect(await resolveCheckpoint(campaign, "--reference", "promoted")).toEqual(least);
    expect(SESSION_OPTIONS.parent.default).toBe("latest");
    await expect(resolveCheckpoint(campaign, "--reference", "start")).rejects.toThrow(
      "--reference start is no harness this campaign keeps",
    );

    const child = join(root, "child");
    cpSync(least.dir, child, { recursive: true });
    writeFileSync(join(child, "agent", "BUILT_AGENTS.md"), "Multiply first.\n");
    const { digest } = await openHarness(child);
    cpSync(child, join(campaign.states, digest), { recursive: true });
    append(campaign.log, "build.finished", {
      session: "b-1",
      harness: digest,
      changed: true,
      ended: "finished",
    });
    append(campaign.log, "comparison.reported", { session: "b-1", reading: "step", fresh: digest });
    const built = { dir: join(campaign.states, digest), digest };
    expect(await resolveCheckpoint(campaign, "--parent", "latest")).toEqual(built);
    expect(await resolveCheckpoint(campaign, "--reference", "starter")).toEqual(least);
    expect(await resolveCheckpoint(campaign, "--reference", digest)).toEqual(built);
    expect(await resolveCheckpoint(campaign, "--parent", least.digest)).toEqual(least);
    expect(await resolveCheckpoint(campaign, "--harness", "B")).toEqual(built);
    await expect(resolveCheckpoint(campaign, "--harness", "C")).rejects.toThrow(
      "--harness C is no harness this campaign keeps",
    );
    mkdirSync(join(campaign.states, "tree-x"));
    await expect(resolveCheckpoint(campaign, "--harness", "C")).rejects.toThrow(
      `whole: ${[digest, least.digest].toSorted().join(", ")}.`,
    );
    await expect(resolveCheckpoint(campaign, "--parent", "tree-x")).rejects.toThrow(
      "is no harness this campaign keeps",
    );
    writeFileSync(join(built.dir, "agent", "BUILT_AGENTS.md"), "Add first.\n");
    await expect(resolveCheckpoint(campaign, "--parent", "latest")).rejects.toThrow(
      `${built.dir} no longer opens as the harness it is kept as`,
    );
  });

  it("imports a harness built elsewhere, kept as a session keeps one, and records where it came from", async () => {
    const campaign = await openCampaign(ARGS);
    const least = await starter(campaign);
    const handed = join(root, "handed", "harness");
    cpSync(least.dir, handed, { recursive: true });
    writeFileSync(join(handed, "agent", "BUILT_AGENTS.md"), "Imported: run the engine, then record.\n");
    mkdirSync(join(handed, TOOL_TREE_DIR, "bin"), { recursive: true });
    writeFileSync(join(handed, TOOL_TREE_DIR, "bin", "engine"), "#!/bin/sh\necho engine\n", { mode: 0o755 });
    const { digest } = await openHarness(handed);
    const flags = ["--name", NAME, "--harness", handed];
    const was = { latest: latestBuilt(read(campaign.log)), promoted: promoted(read(campaign.log)) };
    const trees = () => readdirSync(campaign.states).filter((name) => name.startsWith("tree-")).length;
    const treesBefore = trees();
    const imported = await importCommand([...flags, "--note", "epoch 0: the engine harness"]);
    expect(imported).toEqual({ digest, dir: join(campaign.states, digest) });
    expect(lstatSync(join(imported.dir, TOOL_TREE_DIR)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(imported.dir, TOOL_TREE_DIR, "bin", "engine"), "utf8")).toContain("echo engine");
    expect(await resolveCheckpoint(campaign, "--parent", digest)).toEqual(imported);
    expect(await resolveCheckpoint(campaign, "--reference", `programs-of:${digest}`)).not.toEqual(imported);
    const events = read(campaign.log).filter(({ kind }) => kind === "harness.imported");
    expect(events.map(({ data }) => data)).toEqual([
      { harness: digest, from: join("handed", "harness"), note: "epoch 0: the engine harness" },
    ]);
    expect({ latest: latestBuilt(read(campaign.log)), promoted: promoted(read(campaign.log)) }).toEqual(was);
    expect(await importCommand(flags)).toEqual(imported);
    expect(read(campaign.log).filter(({ kind }) => kind === "harness.imported")).toHaveLength(1);
    const stray = join(root, "stray");
    lay(stray, { "note.txt": "not a harness\n" });
    await expect(importCommand(["--name", NAME, "--harness", stray])).rejects.toThrow();
    expect(readdirSync(campaign.states).filter((name) => name.startsWith("importing-"))).toEqual([]);
    expect(trees()).toBe(treesBefore + 1);
    await expect(importCommand(["--name", "never-opened", "--harness", handed])).rejects.toThrow(
      "has no folder yet",
    );
  });

  it("refuses a harness whose programs link outside the folder it lies in", async () => {
    await openCampaign({ ...ARGS, name: FRESH });
    const handed = join(root, "linked", "harness");
    cpSync(FIXTURE, handed, { recursive: true });
    const elsewhere = join(root, "elsewhere");
    lay(elsewhere, { "bin/engine": ["#!/bin/sh\necho elsewhere\n", 0o755] });
    symlinkSync(elsewhere, join(handed, TOOL_TREE_DIR));
    await expect(importCommand(["--name", FRESH, "--harness", handed])).rejects.toThrow("outside");
    const states = join(root, "other-states");
    const kept = join(states, "kept");
    cpSync(FIXTURE, kept, { recursive: true });
    cpSync(elsewhere, join(states, "tree-1"), { recursive: true });
    symlinkSync(join("..", "tree-1"), join(kept, TOOL_TREE_DIR));
    const imported = await importCommand(["--name", FRESH, "--harness", kept]);
    expect(readFileSync(join(imported.dir, TOOL_TREE_DIR, "bin", "engine"), "utf8")).toContain(
      "echo elsewhere",
    );
  });

  it("starts no paid comparison without a dollar cap or a Referee", async () => {
    const flags = PACK;
    await expect(checkpointCommand(["--id", "z-8", ...flags])).rejects.toThrow(
      "name --cap, the billed dollars this comparison may hold",
    );
    expect(capNamed({ cap: "375", reserve: "10" }, "paid")).toEqual({ dollars: 375, reserve: 10 });
    for (const [cap, reserve] of [
      ["$40", "10"],
      ["0", "10"],
      ["40", "-1"],
      ["forty", "10"],
    ] as const) {
      expect(() => capNamed({ cap, reserve }, "scripted")).toThrow(
        `--cap ${cap} --reserve ${reserve}: a cap and its reserve are dollars as plain numbers, each above nothing`,
      );
    }
    await expect(
      sessionCommand([...flags, "--session", "z-8", "--builder", "faux/none", "--cap", "$40"]),
    ).rejects.toThrow("--cap $40 --reserve 3: a cap and its reserve are dollars as plain numbers");
    expect(capNamed({ reserve: "10" }, "scripted")).toBeUndefined();
    expect(capNamed({ cap: "40", reserve: "5" }, "scripted")).toEqual({ dollars: 40, reserve: 5 });
    await expect(checkpointCommand(["--id", "z-8", "--cap", "40", ...flags])).rejects.toThrow(
      "name --reviewer, the Referee that rules each rejection",
    );
    for (const mode of ["paid", "scripted"] as const) {
      expect(refereeNamed({ reviewer: SERVED, "reviewer-effort": "medium" }, mode)).toEqual({
        model: SERVED,
        effort: "medium",
      });
    }
    expect(refereeNamed({ "reviewer-effort": "high" }, "scripted")).toBeNull();
    expect({ ...SESSION_OPTIONS, ...COMPARISON_OPTIONS }).not.toHaveProperty("budget");
    const campaign = await openCampaign(ARGS);
    expect(read(campaign.log).some(({ data }) => data.session === "z-8")).toBe(false);
  });

  it("refuses a paid comparison started by hand where a launch of it would be refused", async () => {
    const campaign = await openCampaign(ARGS);
    const flags = [...PACK, "--cap", "100", "--reviewer", SERVED, "--parent", "starter"];
    const unread = "the campaign's checker has never been read: run tools/eval/accept.ts";
    await expect(
      checkpointCommand(["--id", "z-5", "--new", "starter", ...flags.slice(0, -2)]),
    ).rejects.toThrow(unread);
    await expect(
      checkpointCommand(
        ["--id", "z-5", "--new", "starter", ...flags.slice(0, -2)],
        rehearsal(() => undefined),
      ),
    ).rejects.toThrow("there is nothing to compare");
    expect(read(campaign.log).some(({ data }) => data.session === "z-5")).toBe(false);
  });

  it("runs a Builder session by itself under a cap, and refuses one by hand as a launch would", async () => {
    const campaign = await openCampaign(ARGS);
    await prepare();
    const flags = [...PACK, "--parent", "starter", "--session", "z-6"];
    await expect(sessionCommand([...flags, "--builder", "faux/none"])).rejects.toThrow(
      "name --cap, the billed dollars",
    );
    await expect(sessionCommand([...flags, "--builder", "faux/none", "--cap", "100"])).rejects.toThrow(
      "name --reviewer",
    );
    await expect(
      sessionCommand([...flags, "--cap", "100", "--reviewer", SERVED, "--level", "0.02"]),
    ).rejects.toThrow("--level");
    await expect(
      sessionCommand([...flags, "--cap", "100", "--reviewer", SERVED, "--builder", SERVED]),
    ).rejects.toThrow("the campaign's checker has never been read: run tools/eval/accept.ts");
    const against: string[] = [];
    const seats = rehearsal((opened, given) => {
      expect(opened.log).toBe(campaign.log);
      against.push(given.reference);
    });
    await expect(sessionCommand(flags, seats)).rejects.toThrow("name --builder");
    expect(against).toEqual([(await starter(campaign)).dir]);
    expect(read(campaign.log).some(({ data }) => data.session === "z-6")).toBe(false);
  });

  it("records a promotion on the operator's word, and compares against the promoted harness from then on", async () => {
    const campaign = await openCampaign(ARGS);
    const least = await starter(campaign);
    const made = join(root, "made");
    cpSync(least.dir, made, { recursive: true });
    writeFileSync(join(made, "agent", "BUILT_AGENTS.md"), "Multiply the base by six.\n");
    const { digest } = await openHarness(made);
    cpSync(made, join(campaign.states, digest), { recursive: true });
    const promote = async (...more: string[]) => said(promoteCommand, ["--name", NAME, ...more]);
    const promotions = () =>
      read(campaign.log).flatMap(({ kind, data }) => (kind === "harness.promoted" ? [data] : []));
    const asked = await promote("--harness", digest);
    expect(asked).toContain("the reference harness is the starter");
    expect(asked).toContain(`no comparison on record measured harness ${digest}`);
    expect(asked).toContain("nothing is recorded without --yes");
    expect(promotions()).toEqual([]);
    expect(await promote("--harness", digest.slice(0, 8))).toContain("is no harness this campaign keeps");
    const refused = await promote("--harness", digest, "--yes");
    expect(refused).toContain(
      `the plan would not promote it now: harness ${digest.slice(0, 8)} has not beaten the reference harness in a comparison yet`,
    );
    expect(refused).toContain(
      "not promoted: a harness is only promoted after beating the reference harness in a comparison",
    );
    expect(promotions()).toEqual([]);
    const despite = "the record is under test";
    expect(await promote("--harness", digest, "--yes", "--despite", despite)).toContain(
      "is the reference harness from here on",
    );
    expect(promotions()).toEqual([{ harness: digest, from: least.digest, rests: [], despite }]);
    expect((await resolveCheckpoint(campaign, "--reference", "promoted")).digest).toBe(digest);
    expect(await promote("--harness", digest, "--yes")).toMatch(
      new RegExp(`^[A-Z]+ ${digest} is the campaign's reference harness already`, "mu"),
    );
    expect(promotions()).toHaveLength(1);
    const against: string[] = [];
    const flags = [...PACK, "--cap", "100", "--reviewer", SERVED, "--parent", "starter", "--session", "z-3"];
    const seats = rehearsal((opened, given) => {
      expect(opened.log).toBe(campaign.log);
      against.push(given.reference);
    });
    await expect(sessionCommand(flags, seats)).rejects.toThrow("name --builder");
    const named = ["--id", "z-3", "--reference", "starter", "--new", "starter", ...flags.slice(0, -4)];
    const lock = join(dirname(campaign.log), "campaign.lock");
    expect(hold(lock)).toBe(true);
    try {
      await expect(checkpointCommand(named, seats)).rejects.toThrow("already held");
    } finally {
      release(lock);
    }
    await expect(checkpointCommand(named, seats)).rejects.toThrow("there is nothing to compare");
    expect(against).toEqual([join(campaign.states, digest), least.dir]);
    await promote("--harness", "starter", "--yes");
    expect(await resolveCheckpoint(campaign, "--reference", "promoted")).toEqual(least);
  });

  it("runs every command under the campaign's recorded setting, and refuses one that names another", async () => {
    const campaign = await openCampaign(ARGS);
    const flags = [...PACK, "--cap", "100", "--reviewer", SERVED, "--parent", "starter", "--session", "z-4"];
    const refused = "--solve-minutes 0: a solve's wall is a whole number of minutes";
    await expect(sessionCommand([...flags, "--solve-minutes", "0"])).rejects.toThrow(refused);
    const checkpoint = async (...more: string[]) =>
      checkpointCommand(["--id", "z-4", ...flags.slice(0, -4), ...more]);
    await expect(checkpoint("--solve-minutes", "0")).rejects.toThrow(refused);
    append(campaign.log, "campaign.setting", {
      solver: null,
      minutes: 8,
      turns: 24,
      modelTurns: 40,
      tasks: null,
      target: 12,
    });
    const seen: number[] = [];
    const seats = rehearsal((opened) => {
      seen.push(opened.limits.wallSeconds, opened.limits.modelTurns ?? 0);
    });
    await expect(sessionCommand(flags, seats)).rejects.toThrow("name --builder");
    expect(seen).toEqual([480, 40]);
    const other =
      "--solve-minutes 5 names another setting than the campaign's, which was recorded as --solve-minutes 8";
    await expect(sessionCommand([...flags, "--solve-minutes", "5"], seats)).rejects.toThrow(other);
    await expect(checkpoint("--solve-minutes", "5")).rejects.toThrow(other);
    await expect(sessionCommand([...flags, "--solve-minutes", "5", "--new-setting"], seats)).rejects.toThrow(
      "--new-setting",
    );
    expect(seen).toEqual([480, 40]);
    const kept = read(campaign.log).filter(({ kind }) => kind === "campaign.setting");
    expect(kept.map(({ data }) => data.minutes)).toEqual([8]);
    expect(read(campaign.log).some(({ data }) => data.session === "z-4")).toBe(false);
  });

  it("refuses a paid command's first record of another setting as it opens the campaign, and no rehearsal's", async () => {
    const campaign = await openCampaign({ ...ARGS, name: UNRECORDED });
    const condition = recordCondition(campaign.log, conditionOf("v-1", "h-1", { modelTurns: 15 }));
    append(campaign.log, "solve.started", { solve: "s-1", condition });
    const before = read(campaign.log).length;
    const flags = ["--name", UNRECORDED, "--cap", "100", "--reviewer", SERVED];
    const refusal = await sessionCommand([...flags, "--session", "u-1", "--builder", SERVED]).catch(
      (error: unknown) => (error instanceof Refused ? "the admission's" : errorMessage(error)),
    );
    expect(refusal).toContain("records no setting yet, and this command names another");
    expect(refusal).toContain("--solve-model-turns 15");
    await expect(checkpointCommand(["--id", "u-2", ...flags])).rejects.toThrow("records no setting yet");
    expect(read(campaign.log)).toHaveLength(before);
    await expect(
      sessionCommand(
        [...flags, "--session", "u-1"],
        rehearsal(() => undefined),
      ),
    ).rejects.toThrow("name --builder");
  });
  it("logs a held-out task feasible where its accepted answer passes today's checks, and no other", async () => {
    const preparedUnder = async (name: string, check: string) => {
      layOutDraft(folderOf(name), {
        ...fixtureDraft(TASKS, 1),
        evaluator: `export const checks = { "check-product": ${check} };\n`,
      });
      const flags = ["--name", name, "--practice", "0"];
      const campaign = await openCampaign({ name });
      const first = await said(prepareCommand, flags);
      return { first, again: await said(prepareCommand, flags), campaign };
    };
    const right = "(req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6)";
    const passed = await preparedUnder(PROVEN, right);
    const [first] = TASKS;
    expect(passed.first).toContain(
      `${first?.taskId ?? ""}: an accepted answer passes today's verifier, so a valid answer to it is on record`,
    );
    expect(passed.again).not.toContain(`${first?.taskId ?? ""}:`);
    const feasible = read(passed.campaign.log).filter(({ kind }) => kind === "task.feasible");
    expect(feasible.map(({ data }) => data.version)).toEqual(
      TASKS.slice(0, 1).map((task) => taskVersion(passed.campaign.pack(task))),
    );
    const rejected = await preparedUnder(UNPROVEN, "() => false");
    expect(rejected.first).not.toContain(`${first?.taskId ?? ""}:`);
    expect(read(rejected.campaign.log).filter(({ kind }) => kind === "task.feasible")).toEqual([]);
  });
});

describe("the judged comparison's reserve", () => {
  it("adds its judging to the test's price, so a cap the solves alone fit refuses a judged comparison", () => {
    for (const [solves, pairsPerTask] of [
      [1, 1],
      [2, 3],
      [3, 3],
      [4, 6],
    ] as const) {
      for (const held of [6, 12, 30]) {
        const supply = { held, awaiting: 0, released: 0, faults: 0, frozen: true, billed: 1 };
        const scored = Math.min(12, held);
        const solvesPrice = 2 * scored * solves;
        const judging = pairsPerTask * JUDGE_PAIR_PRIOR_DOLLARS * scored;
        const short = (judged: boolean, dollars: number) =>
          refusals(
            { ...supply, stop: stopRule([]) },
            { target: 12, level: 0.25, solves, judged, cap: { dollars, reserve: 1 } },
          ).some(({ code }) => code === "cap-short");
        expect([short(false, solvesPrice), short(true, solvesPrice)]).toEqual([false, true]);
        expect([short(true, solvesPrice + judging), short(true, solvesPrice + judging - 0.01)]).toEqual([
          false,
          true,
        ]);
      }
    }
  });

  it("reads the starter over the whole target and draws the candidate screen across the full selected set", async () => {
    const pool = fixtureTasks(20 + SCREEN_TASKS).map((task, i) => ({
      ...task,
      family: `fam-${String(i % 5)}`,
    }));
    layOutPack(folderOf(STARTER_DRAW), pool, 0);
    const campaign = await openCampaign({ name: STARTER_DRAW });
    const baseStarter = await starter(campaign);
    const makeHarness = async (note: string) => {
      const dir = mkdtempSync(join(root, "harness-"));
      cpSync(baseStarter.dir, dir, { recursive: true });
      writeFileSync(join(dir, "agent", GUIDE_FILE), `${note}\n`);
      const kept = await openHarness(dir);
      cpSync(dir, join(campaign.states, kept.digest), { recursive: true });
      return kept;
    };
    const h1 = await makeHarness("candidate one");
    const h2 = await makeHarness("candidate two");
    append(campaign.log, "campaign.opened", { patience: 2 });
    append(campaign.log, "checker.read", {
      contract: contractHash(campaign.contract),
      checks: "k",
      faults: [],
    });
    append(campaign.log, "contract.frozen", { contract: contractHash(campaign.contract), checks: "k" });
    append(campaign.log, "solve.started", {
      solve: "prior-bill",
      task: "prior",
      harness: baseStarter.digest,
      condition: "c-prior",
    });
    append(campaign.log, "solve.finished", { solve: "prior-bill", ending: { outcome: "pass" }, billed: 1 });
    append(campaign.log, "harness.promoted", { harness: h1.digest, from: baseStarter.digest });
    const admit = (task: (typeof pool)[number]) => {
      const version = taskVersion(campaign.pack(task));
      append(campaign.log, "task.proposed", { version, family: task.family, taskId: task.taskId });
      append(campaign.log, "task.gate", { version, outcome: "passed", gate: 1 });
      return version;
    };
    for (const task of pool.slice(0, 20)) admit(task);
    const expectedStarter = scoredSet(read(campaign.log), 20, publicContractHash(campaign.contract)).tasks;
    let solveSeq = 0;
    const sampleCond = testCondition(expectedStarter[0] ?? "", baseStarter.digest);
    const condSetting = settingId(sampleCond);
    const seated: NonNullable<Parameters<typeof runCheckpoint>[0]["seated"]> = () => ({
      paid: true,
      builder: null,
      setting: condSetting,
      solve: (pkg, harness, _signal, comparison) => {
        solveSeq += 1;
        const solve = `sv-${String(solveSeq)}`;
        const version = taskVersion(pkg);
        const condObj = testCondition(version, harness.digest);
        const cond = hashJsonValue(condObj);
        append(campaign.log, "condition.recorded", { id: cond, condition: requireJsonValue(condObj) });
        append(campaign.log, "solve.started", {
          solve,
          task: version,
          harness: harness.digest,
          condition: cond,
          comparison: comparison ?? null,
        });
        const ending = { outcome: "pass" as const };
        append(campaign.log, "solve.finished", { solve, ending, billed: 0.1, turns: 1 });
        append(campaign.log, "verdict", {
          solve,
          task: version,
          harness: harness.digest,
          valid: true,
          checker: { checks: {} },
        });
        return Promise.resolve({ solve, ending });
      },
    });
    const setting = settingAsked({ target: "20", solves: "2" }, null);
    const logSpy = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(
        runCheckpoint({
          campaign,
          setting,
          cap: { dollars: 59, reserve: 1 },
          id: "g-short",
          reference: h1.digest,
          fresh: baseStarter.digest,
          level: 0.02,
          defects: 3,
          reviewer: { model: SERVED, effort: "medium" },
          seated,
        }),
      ).rejects.toThrow("budget cap");
      const starterReport = await runCheckpoint({
        campaign,
        setting,
        cap: { dollars: 85, reserve: 1 },
        id: "g-starter",
        reference: h1.digest,
        fresh: baseStarter.digest,
        level: 0.02,
        defects: 3,
        reviewer: { model: SERVED, effort: "medium" },
        seated,
      });
      expect(starterReport.versions).toHaveLength(20);
      const starterStart = read(campaign.log).find(
        ({ kind, data }) => kind === "comparison.started" && data.session === "g-starter",
      )?.data;
      expect(starterStart?.tasks).toEqual(expectedStarter);
      expect(starterStart?.screen).toBeUndefined();

      const added = pool.slice(20).map(admit);
      const trace = read(campaign.log);
      const selected = scoredSet(trace, 20, publicContractHash(campaign.contract)).tasks;
      expect(new Set(selected.slice(0, SCREEN_TASKS))).toEqual(new Set(added));
      const candReport = await runCheckpoint({
        campaign,
        setting,
        cap: { dollars: 85, reserve: 1 },
        id: "g-cand",
        reference: h1.digest,
        fresh: h2.digest,
        level: 0.02,
        defects: 3,
        reviewer: { model: SERVED, effort: "medium" },
        seated,
      });
      expect(candReport.versions).toHaveLength(20);
      const candStart = read(campaign.log).find(
        ({ kind, data }) => kind === "comparison.started" && data.session === "g-cand",
      )?.data;
      const draw = publicDraw(trace, selected, "g-cand");
      expect(candStart?.tasks).toEqual(draw);
      const freshCount = draw.slice(0, SCREEN_TASKS).filter((task) => added.includes(task)).length;
      expect(freshCount).toBeGreaterThan(0);
      expect(freshCount).toBeLessThan(SCREEN_TASKS);
      expect(candStart?.screen).toBe(SCREEN_TASKS);

      append(campaign.log, "harness.promoted", { harness: h2.digest, from: h1.digest });
      append(campaign.log, "comparison.started", {
        session: "g-resumed-bad",
        old: h2.digest,
        fresh: baseStarter.digest,
        starter: baseStarter.digest,
        tasks: expectedStarter,
      });
      await expect(
        runCheckpoint({
          campaign,
          setting,
          cap: { dollars: 85, reserve: 1 },
          id: "g-resumed-bad",
          reference: h2.digest,
          fresh: baseStarter.digest,
          level: -0.01,
          defects: 3,
          reviewer: { model: SERVED, effort: "medium" },
          seated,
        }),
      ).rejects.toThrow("level lies between 0 and 1");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("enforces family share, partial powered draws, screen=10, and no automatic starter anchors on freshIncumbent", async () => {
    const pool = fixtureTasks(59).map((task, i) => ({
      ...task,
      family:
        i < 15
          ? `fam-a-${String(i % 4)}`
          : i < 39
            ? i < 27
              ? "fam-heavy"
              : `fam-b-${String((i - 27) % 3)}`
            : `fam-c-${String((i - 39) % 4)}`,
    }));
    layOutPack(folderOf(FRESH_INC), pool, 0);
    const campaign = await openCampaign({ name: FRESH_INC });
    const baseStarter = await starter(campaign);
    const makeHarness = async (note: string) => {
      const dir = mkdtempSync(join(root, "harness-"));
      cpSync(baseStarter.dir, dir, { recursive: true });
      writeFileSync(join(dir, "agent", GUIDE_FILE), `${note}\n`);
      const kept = await openHarness(dir);
      cpSync(dir, join(campaign.states, kept.digest), { recursive: true });
      return kept;
    };
    const [h1, h2] = await Promise.all([makeHarness("fresh-inc-1"), makeHarness("fresh-inc-2")]);
    append(campaign.log, "campaign.opened", {
      freshIncumbent: true,
      starter: baseStarter.digest,
      patience: 2,
      terms: { target: 20, solves: 2, level: DEFAULT_LEVEL },
    });
    append(campaign.log, "checker.read", {
      contract: contractHash(campaign.contract),
      checks: "k",
      faults: [],
    });
    append(campaign.log, "contract.frozen", { contract: contractHash(campaign.contract), checks: "k" });
    const admit = (task: (typeof pool)[number]) => {
      const version = taskVersion(campaign.pack(task));
      append(campaign.log, "task.proposed", { version, family: task.family, taskId: task.taskId });
      append(campaign.log, "task.gate", { version, outcome: "passed", gate: 1 });
      return version;
    };
    let winner = h1.digest;
    let seq = 0;
    const condSetting = settingId(testCondition("t", baseStarter.digest));
    const seated: NonNullable<Parameters<typeof runCheckpoint>[0]["seated"]> = () => ({
      paid: true,
      builder: null,
      setting: condSetting,
      solve: (pkg, harness, _signal, comparison) => {
        seq += 1;
        const solve = `fi-${String(seq)}`;
        const version = taskVersion(pkg);
        const condObj = testCondition(version, harness.digest);
        const cond = hashJsonValue(condObj);
        append(campaign.log, "condition.recorded", { id: cond, condition: requireJsonValue(condObj) });
        append(campaign.log, "solve.started", {
          solve,
          task: version,
          harness: harness.digest,
          condition: cond,
          comparison: comparison ?? null,
        });
        const ok = harness.digest === winner;
        const ending = ok
          ? ({ outcome: "pass" } as const)
          : ({ outcome: "fail", kind: "no-answer" } as const);
        append(campaign.log, "solve.finished", { solve, ending, billed: 0.1, turns: 1 });
        if (ok) {
          append(campaign.log, "verdict", {
            solve,
            task: version,
            harness: harness.digest,
            valid: true,
            checker: { checks: {} },
          });
        }
        return Promise.resolve({ solve, ending });
      },
    });
    const setting = settingAsked({ target: "20", solves: "2" }, null);
    const run = (id: string, reference: string, fresh: string) =>
      runCheckpoint({
        campaign,
        setting,
        cap: { dollars: 200, reserve: 1 },
        id,
        reference,
        fresh,
        level: DEFAULT_LEVEL,
        defects: 3,
        reviewer: { model: SERVED, effort: "medium" },
        seated,
      });
    const screenOf = (id: string) =>
      read(campaign.log).find(({ kind, data }) => kind === "comparison.started" && data.session === id)?.data
        .screen;
    const logSpy = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      append(campaign.log, "build.checkpoint", { harness: h1.digest, incumbent: baseStarter.digest });
      for (const task of pool.slice(0, 14)) admit(task);
      await expect(run("g-fi-14", baseStarter.digest, h1.digest)).rejects.toThrow("powered draw");

      for (const task of pool.slice(14, 15)) admit(task);
      const r1 = await run("g-fi-15", baseStarter.digest, h1.digest);
      expect([r1.versions.length, r1.reading, screenOf("g-fi-15")]).toEqual([15, "step", SCREEN_TASKS]);

      append(campaign.log, "harness.promoted", { harness: h1.digest, from: baseStarter.digest });
      append(campaign.log, "build.checkpoint", { harness: h2.digest, incumbent: h1.digest });
      const familyOf = new Map(pool.slice(15, 39).map((task) => [admit(task), task.family] as const));
      winner = h2.digest;
      const r2 = await run("g-fi-20", h1.digest, h2.digest);
      expect([r2.versions.length, r2.reading]).toEqual([20, "step"]);
      expect(r2.versions.filter((v) => familyOf.get(v) === "fam-heavy").length).toBeLessThanOrEqual(8);
      const startedR2 = read(campaign.log).find(
        ({ kind, data }) => kind === "comparison.started" && data.session === "g-fi-20",
      )?.data.tasks;
      expect(
        Array.isArray(startedR2)
          ? startedR2.slice(0, SCREEN_TASKS).filter((v) => isString(v) && familyOf.get(v) === "fam-heavy")
              .length
          : 99,
      ).toBeLessThanOrEqual(4);

      append(campaign.log, "harness.promoted", { harness: h2.digest, from: h1.digest });
      for (const task of pool.slice(39, 59)) admit(task);
      await expect(run("g-fi-anchor", h2.digest, baseStarter.digest)).rejects.toThrow("frozen pair");
    } finally {
      logSpy.mockRestore();
    }
  });
});
