import { afterAll, describe, expect, it } from "bun:test";
import { append } from "../src/kernel/log.ts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { join } from "../src/meta/path.ts";
import DOMAINS from "../tools/runs/domains.json" with { type: "json" };
import { writeReceipt } from "../tools/runs/receipt.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";
import { waitFor } from "./helpers/processes.ts";

const fixtures: string[] = [];
const CLI = "tools/runs/cli.ts";
const LOGIN = String(100);
const LOGINS = [LOGIN, String(101), String(102)];
const READ = `async (wanted) => wanted.map((login) => ({login,plain:false,via:"oauth-usage",notes:[],fiveHour:{pct:0,resetsAt:null},sevenDay:{pct:0,resetsAt:new Date(Date.now()+Number(login)*86400000).toISOString()}}))`;

afterAll(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const made = fakeHosts();
  fixtures.push(made.root);
  const other = { ...made.host, name: "peer", ssh: "fake-peer", capacity: 1 };
  return { ...made, other };
}

function campaign(made: ReturnType<typeof fixture>, name: string, tree = join(made.root, "remote")) {
  const folder = join(tree, ".ana", "d2", name);
  mkdirSync(folder, { recursive: true });
  const log = join(folder, "log.jsonl");
  writeReceipt(log, "run-1", {
    at: new Date().toISOString(),
    pid: 42,
    flags: [],
    envFile: null,
    commit: made.commit,
    dirty: false,
    load: 0,
    cores: 2,
  });
  append(log, "campaign.waited", { for: "provider", until: "2099-01-01T00:00:00.000Z", ms: 60_000 });
  return { folder, log, tree };
}

describe.concurrent("fleet workflows", () => {
  it("resolves fresh domains from the campaign commit and refuses stale packs before dispatch", async () => {
    const made = fixture();
    const active = DOMAINS.jobstat.pack;
    const preview = (name: string, ...args: string[]) =>
      made.runScriptAsync(CLI, ["fresh", name, "--host", "here", "--model", "gemini", ...args]);
    for (const name of ["jobstat", active, "esp32"]) {
      const result = await preview(name);
      const pack = name === "esp32" ? name : active;
      expect(result.code).toBe(0);
      expect(result.out).toContain(`launch ${pack}-fresh-gemini`);
      expect(result.out).toContain(`--project ${pack}-fresh`);
      expect(result.out).not.toContain("--prompt-file");
    }
    const pin = "jobstat-anabasis-v17";
    const stale = await made.runScriptAsync(CLI, ["fresh", "esp32", pin, "--yes"]);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain(`no domain ${pin}`);
    expect(
      made.recorded().some(({ tool, args }) => tool === "ssh" && args.at(-1)?.includes("fresh") === true),
    ).toBe(false);
    const commit = "b".repeat(40);
    const previous = await made.runScriptAsync(CLI, ["fresh", "jobstat", "--at", commit], {
      FAKE_AT: commit,
      FAKE_DOMAINS: JSON.stringify({ jobstat: { prompt: pin } }),
    });
    expect(previous.err).toContain("runs launch with --prompt-file");
    expect(made.recorded().some(({ args }) => args.includes(`${commit}:tools/runs/domains.json`))).toBe(true);
    for (const args of [["--prompt", "other"], ["--prompt-file=other"], ["--project", "other"]]) {
      const rejected = await preview("jobstat", "--", ...args);
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain("runs launch");
    }
  });

  it("passes the exact pinned brief to local and placed Opus campaigns", async () => {
    const made = fixture();
    const pack = "jobstat-anabasis-v17";
    const prompt = "A recipient's brief.\nKeep both lines.";
    const commit = "b".repeat(40);
    const result = await made.runAsync(
      `
      import { mock } from "bun:test";
      import { flagsOf } from "REPOSITORY/tools/campaign/campaign-terms.ts";
      const launched = [];
      mock.module("REPOSITORY/tools/runs/manage.ts", () => ({ launch: async (args) => {
        const flags = flagsOf(args.slice(args.indexOf("--") + 1));
        launched.push([flags.project, flags.prompt]);
      }}));
      const { fresh } = await import("REPOSITORY/tools/runs/fresh.ts");
      const flags = ["--at", "${commit}", "--model", "opus", "--yes"];
      await fresh(["jobstat", "--host", "here", ...flags]);
      await fresh(["${pack}", "--placed", ...flags]);
      console.log(JSON.stringify(launched));`,
      {
        FAKE_AT: commit,
        FAKE_DOMAINS: JSON.stringify({ jobstat: { pack, prompt } }),
        CLAUDE_CODE_OAUTH_TOKEN: "fixture",
      },
    );
    expect(result.code).toBe(0);
    const expected = [`${pack}-fresh`, prompt];
    expect(result.out.trim()).toBe(JSON.stringify([expected, expected]));
  });

  it("a local fresh refused after its worktree is made removes that worktree, so the next fresh takes the plain name", async () => {
    const made = fixture();
    const codexHome = join(made.root, "codex");
    mkdirSync(codexHome);
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString(
      "base64url",
    );
    writeFileSync(
      join(codexHome, "auth.json"),
      JSON.stringify({ tokens: { access_token: `e30.${payload}.sig`, refresh_token: "r" } }),
    );
    const fresh = (yes: boolean, extra: readonly string[] = []) =>
      made.runScriptAsync(
        CLI,
        ["fresh", "esp32", "--model", "gpt", "--host", "here", ...extra, ...(yes ? ["--yes"] : [])],
        { CODEX_HOME: codexHome },
      );
    const planned = (out: string) => /would make (\S+) at/u.exec(out)?.[1];
    const dry = await fresh(false);
    expect(dry.code).toBe(0);
    const tree = planned(dry.out);
    expect(tree).toBeDefined();
    expect(dry.out).not.toContain("--external-web-search");
    const web = await fresh(false, ["--no-ablation", "--external-web-search"]);
    expect(web.code).toBe(0);
    expect(planned(web.out)).toBe(tree);
    expect(web.out).toContain("--external-web-search");
    expect(web.out).not.toContain("--ablation");
    const refused = await fresh(true);
    expect(refused.code).toBe(1);
    expect(existsSync(tree ?? "")).toBe(false);
    const retry = await fresh(false);
    expect(retry.code).toBe(0);
    expect(planned(retry.out)).toBe(tree);
    expect(retry.out).toContain("--ablation");
    expect(retry.out).not.toContain("--external-web-search");
  });

  it("a batch sends its whole remote plan sequentially and stops on any failed launch exit", async () => {
    const made = fixture();
    const packs = ["esp32", "jobstat"];
    const options = ["--no-ablation", "--external-web-search"];
    const command = `import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(${JSON.stringify([...packs, ...options, "--logins", LOGINS.join(","), "--yes"])}, ${READ});`;
    const env = { ANA_LOGINS: LOGINS.join(","), ANA_LOGIN_RUNS: "1", ANA_RUN_HOSTS: made.host.name };
    const result = await made.runAsync(command, env);
    expect(result.code).toBe(0);
    expect(result.out.indexOf("fresh batch plan")).toBeLessThan(
      result.out.indexOf("prepare a detached controller"),
    );
    const remoteFresh = () =>
      made.recorded().flatMap(({ tool, args }) => {
        const commandLine = args.at(-1);
        return tool === "ssh" && commandLine?.includes("fresh") === true ? [commandLine] : [];
      });
    const commands = remoteFresh();
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain(DOMAINS.jobstat.pack);
    for (const line of commands) {
      for (const option of options) expect(line).toContain(option);
      expect(line.split("ablation")).toHaveLength(2);
    }
    const failed = await made.runAsync(command, {
      ...env,
      FAKE_FLEET: JSON.stringify({ [made.host.ssh]: { freshExit: 7 } }),
    });
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("remaining packs were not started");
    expect(remoteFresh()).toHaveLength(3);
  });

  it("gives exact pack reservations priority over domain reservations", async () => {
    const made = fixture();
    const pin = DOMAINS.jobstat.pack;
    for (const [pack, host] of [
      [pin, "peer"],
      ["other", "runner"],
    ] as const) {
      const plan = await made.runScriptAsync(CLI, ["fresh", "jobstat", "--model", "gemini"], {
        ANA_HOSTS: JSON.stringify([
          { ...made.host, packs: ["jobstat"] },
          { ...made.other, packs: [pack] },
        ]),
      });
      expect(plan.code).toBe(0);
      expect(plan.out).toContain(`${host}: prepare a detached controller`);
    }
  });

  it("a missing login anywhere in a batch prevents every launch after printing the whole plan", async () => {
    const made = fixture();
    const fleet = { [made.host.ssh]: { loginPresent: "true" }, [made.other.ssh]: { loginPresent: "false" } };
    const command = `import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(["esp32", "truss", "--yes"], ${READ});`;
    const result = await made.runAsync(command, {
      ANA_HOSTS: JSON.stringify([
        { ...made.host, packs: ["esp32"] },
        { ...made.other, packs: ["truss"] },
      ]),
      ANA_LOGINS: LOGINS.join(","),
      ANA_LOGIN_RUNS: "2",
      FAKE_FLEET: JSON.stringify(fleet),
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain("1. esp32 -> runner");
    expect(result.out).toContain("2. truss -> peer");
    expect(result.err).toContain("must be carried to peer first");
    expect(
      made.recorded().some((call) => call.tool === "ssh" && call.args.at(-1)?.includes("fresh") === true),
    ).toBe(false);
  });

  it("continue refuses --after next with another commit before it pauses anything", async () => {
    const made = fixture();
    const source = campaign(made, "local", made.main);
    const before = readFileSync(source.log, "utf8");
    const refused = await made.runScriptAsync(
      CLI,
      ["continue", "local", "--at", "b".repeat(40), "--after", "next", "--yes"],
      { FAKE_AT: "b".repeat(40) },
    );
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--after next can stop the run inside a comparison");
    expect(readFileSync(source.log, "utf8")).toBe(before);
  });

  it("pulse and alerts hear every peer, say once that one is silent, and a routed verb goes to its host", async () => {
    const made = fixture();
    const said = async (args: readonly string[], peer: JsonObject) => {
      const quiet = { pulse: "", alerts: JSON.stringify({ rows: [], held: [], retired: [] }) };
      const first = { ...quiet, pulse: "◆ reported step\nack abc1", holds: ["distant"] };
      const result = await made.runScriptAsync(CLI, args, {
        ANA_HOSTS: JSON.stringify([made.host, made.other]),
        FAKE_FLEET: JSON.stringify({ [made.host.ssh]: first, [made.other.ssh]: { ...quiet, ...peer } }),
      });
      return [result.code, result.out + result.err] as const;
    };
    const asked = () =>
      made
        .recorded()
        .filter(({ tool }) => tool === "ssh")
        .map(({ args }) => args.at(-1) ?? "");
    const silent = { offline: true };
    const [, first] = await said(["pulse"], silent);
    expect(first).toContain("reported step");
    expect(first).toContain("peer is offline");
    expect((await said(["pulse"], silent))[1]).not.toContain("peer is offline");
    expect((await said(["pulse"], {}))[1]).toContain("peer is online again");
    expect(asked().some((line) => line.includes("abc1"))).toBe(true);
    expect((await said(["alerts"], silent))[1]).toContain("on 2 hosts");
    expect((await said(["alerts"], {}))[1]).toBe("");
    expect(await said(["on", "peer", "status"], {})).toEqual([0, "no local runs\n"]);
    const at = ["continue", "distant", "--at", made.commit];
    expect((await said(at, {}))[1]).toContain(
      `runner: prepare a detached controller at ${made.commit.slice(0, 9)}`,
    );
    expect(asked().at(-1)).toContain(made.commit);
    expect((await said([...at, "--at", made.commit], {}))[1]).toContain("name --at once");
  });

  it("connection sharing refuses a substituted control directory before contacting a host", async () => {
    const made = fixture();
    const target = join(made.root, "substitute");
    mkdirSync(target);
    symlinkSync(target, join(made.root, `ana-ssh-${String(process.getuid?.() ?? process.pid)}`));
    const result = await made.runScriptAsync(CLI, ["hosts"], { ANA_TEST_TMPDIR: made.root });
    expect(result.code).toBe(1);
    expect(result.err).toContain("control directory must be private");
    expect(made.recorded().some((call) => call.tool === "ssh")).toBe(false);
  });

  it("S12: one stop locates names on both peers and refuses ambiguous originals before acting", async () => {
    const made = fixture();
    const hosts = JSON.stringify([made.host, made.other]);
    const fleet = { [made.host.ssh]: { holds: ["first"] }, [made.other.ssh]: { holds: ["second"] } };
    const result = await made.runScriptAsync(CLI, ["stop", "first", "second", "--yes"], {
      ANA_HOSTS: hosts,
      FAKE_FLEET: JSON.stringify(fleet),
    });
    expect(result.code).toBe(0);
    expect(
      made.recorded().filter((call) => call.tool === "ssh" && call.args.at(-1)?.includes("stop") === true),
    ).toHaveLength(2);
    const duplicate = await made.runScriptAsync(CLI, ["stop", "first", "--yes"], {
      ANA_HOSTS: hosts,
      FAKE_FLEET: JSON.stringify({
        [made.host.ssh]: { holds: ["first"] },
        [made.other.ssh]: { holds: ["first"] },
      }),
    });
    expect(duplicate.code).toBe(1);
    expect(duplicate.err).toContain("names a campaign on");
    expect(
      made.recorded().filter((call) => call.tool === "ssh" && call.args.at(-1)?.includes("stop") === true),
    ).toHaveLength(2);
  });

  it("a stop ends a run's keeper before its writer, so the keeper cannot start it again between the two", async () => {
    const made = fixture();
    campaign(made, "local", made.main);
    const order = join(made.root, "order");
    const role = (name: string) =>
      Bun.spawn(
        [
          "sh",
          "-c",
          `trap 'echo ${name} >> "$0"; exit 0' TERM; : > "$0.${name}"; while :; do sleep 0.05; done`,
          order,
        ],
        { cwd: made.main, detached: true, stderr: "ignore" },
      );
    const writer = role("writer");
    const keeper = role("keeper");
    await waitFor(() => ["writer", "keeper"].every((name) => existsSync(`${order}.${name}`)));
    const table = {
      "-axo pid=,args=": `${String(writer.pid)} bun tools/campaign/harness-builder.ts --name local\n${String(keeper.pid)} bun ${made.main}/tools/runs/cli.ts keep local --here`,
      "-axo pid=,ppid=": `${String(writer.pid)} 1\n${String(keeper.pid)} 1`,
    };
    const result = await made.runScriptAsync(CLI, ["stop", "local", "--yes"], {
      FAKE_PS_TABLE: JSON.stringify(table),
      FAKE_CWDS: `p${String(writer.pid)}\nn${made.main}\np${String(keeper.pid)}\nn${made.main}`,
    });
    writer.kill("SIGKILL");
    keeper.kill("SIGKILL");
    expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
    expect(readFileSync(order, "utf8").split("\n").filter(Boolean)).toEqual(["keeper", "writer"]);
  });
});
