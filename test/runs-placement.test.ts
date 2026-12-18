import { afterAll, describe, expect, it } from "bun:test";
import { rmSync } from "../src/meta/filesystem.ts";
import { join } from "../src/meta/path.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";

const fixtures: string[] = [];
const LOGIN = String(100);
const OTHER = String(101);
const FRESH =
  'import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(["sample", "--host", "runner", "--login", process.env.FAKE_LOGIN!, "--yes"]);';

afterAll(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const made = fakeHosts();
  fixtures.push(made.root);
  return made;
}

describe.concurrent("placing a fresh campaign", () => {
  it("refuses a fleet-full login before any fetch or launch, even with an explicit host", async () => {
    const made = fixture();
    const result = await made.runAsync(FRESH, {
      FAKE_LOGIN: LOGIN,
      ANA_LOGIN_RUNS: "1",
      FAKE_ACTIVE: JSON.stringify([{ name: "occupied", login: LOGIN, host: made.host.name }]),
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("live-run cap across the fleet");
    expect(made.recorded().some((call) => call.args.includes("fetch"))).toBe(false);
    expect(
      made.recorded().some((call) => call.tool === "ssh" && call.args.at(-1)?.includes("fresh") === true),
    ).toBe(false);
  });

  it("places on a responding host without counting a silent peer as free or vetoing the fleet", async () => {
    const made = fixture();
    const down = { ...made.host, ssh: "fake-down", name: "down" };
    const env = {
      ANA_HOSTS: JSON.stringify([down, made.host]),
      ANA_RUN_HOSTS: "down,runner",
      ANA_LOGIN_RUNS: "1",
      FAKE_FLEET: JSON.stringify({ [down.ssh]: { offline: true } }),
    };
    const run = (host?: string, active: string[] = []) =>
      made.runScriptAsync(
        "tools/runs/cli.ts",
        ["fresh", "sample", "--login", LOGIN, ...(host === undefined ? [] : ["--host", host])],
        {
          ...env,
          FAKE_ACTIVE: JSON.stringify(active.map((login, i) => ({ name: String(i), login, host: "runner" }))),
        },
      );
    const [auto, named, offline, busy, full, fullNamed] = await Promise.all([
      run(),
      run("runner"),
      run("down"),
      run(undefined, [LOGIN]),
      run(undefined, [OTHER, OTHER]),
      run("runner", [OTHER, OTHER]),
    ]);
    for (const result of [auto, named]) {
      expect(result.code).toBe(0);
      expect(result.out).toContain("runner: prepare a detached controller");
      expect(result.err).toContain("not counted on down");
    }
    expect(offline.err).toContain("not counted on down");
    expect(offline.code).toBe(1);
    expect(busy.err).toContain("live-run cap");
    for (const result of [full, fullNamed]) {
      expect(result.code).toBe(1);
      expect(result.err).toContain("no host has room");
    }
    expect(
      made
        .recorded()
        .some(
          ({ tool, args }) =>
            tool === "ssh" && args.at(-2) === down.ssh && args.at(-1)?.includes("catalogue") === true,
        ),
    ).toBe(false);
  });

  it("checks a new writer against live replies while an existing run still needs recovery evidence", async () => {
    const made = fixture();
    const env = {
      FAKE_OFFLINE: "1",
      [`CLAUDE_CODE_OAUTH_TOKEN${LOGIN}`]: "fixture",
    };
    const result = await made.runAsync(
      `
      import { mkdirSync,writeFileSync } from "node:fs"
      import { checkStart } from "REPOSITORY/tools/runs/manage.ts"
      import { campaignOf } from "REPOSITORY/tools/runs/registry.ts"
      const run=campaignOf(process.cwd(),"sample")
      mkdirSync("tools/campaign",{recursive:true})
      writeFileSync("tools/campaign/harness-builder.ts",'console.log("checked writer")')
      const check=()=>checkStart(run,["--model","claude/claude-opus-5-5"],{login:"${LOGIN}",at:undefined})
      await check()
      mkdirSync(".ana/d2/sample",{recursive:true})
      writeFileSync(run.path,"")
      await check()
    `,
      env,
    );
    expect(result.out).toContain("checked writer");
    expect(result.code).toBe(1);
    expect(result.err).toContain("not counted on runner");
  });

  it("asks only for a remote login's presence and refuses a missing key before launch preparation", async () => {
    const made = fixture();
    const [result, local, missing] = await Promise.all([
      made.runAsync(FRESH, { FAKE_LOGIN: LOGIN, FAKE_LOGIN_PRESENT: "false" }),
      made.runScriptAsync("tools/runs/cli.ts", ["active", "--here", "--login", LOGIN], {
        [`CLAUDE_CODE_OAUTH_TOKEN${LOGIN}`]: "fixture-sentinel-never-print",
      }),
      made.runScriptAsync("tools/runs/cli.ts", ["active", "--here", "--login", OTHER]),
    ]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("must be carried to runner first");
    expect(result.err.trim().split("\n")).toHaveLength(1);
    const commands = made
      .recorded()
      .filter((call) => call.tool === "ssh")
      .map((call) => call.args.at(-1) ?? "");
    expect(commands.at(-1)).toContain("--login");
    expect(commands.at(-1)).toContain("--here");
    expect(commands.some((command) => command.includes("if true; then"))).toBe(false);
    expect(result.out).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(local.out.trim()).toBe("true");
    expect(local.err).not.toContain("fixture-sentinel-never-print");
    expect(missing.out.trim()).toBe("false");
  });

  it("refuses a named login the provider refuses, and starts one whose reading failed otherwise", async () => {
    const made = fixture();
    const code = `import { freshLogin } from "REPOSITORY/tools/runs/fresh.ts";
const said = (error: string) => async (logins: readonly string[]) => logins.map((login) => ({login, plain:false, error}));
try { await freshLogin(process.env.FAKE_LOGIN, [], said("OAuth error: HTTP 403; messages HTTP 403, no rate-limit headers")); } catch (error) { console.log(String(error)); }
console.log(await freshLogin(process.env.FAKE_LOGIN, [], said("fetch failed")));`;
    const result = await made.runAsync(code, {
      FAKE_LOGIN: LOGIN,
      [`CLAUDE_CODE_OAUTH_TOKEN${LOGIN}`]: "held",
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain(`login ${LOGIN} is refused by the provider`);
    expect(result.out.trim().split("\n").at(-1)).toBe(LOGIN);
  });

  it("puts a GPT run on no machine that carries one, chosen or named, unless codex:N allows more", async () => {
    const made = fixture();
    const place = `import { placeFresh } from "REPOSITORY/tools/runs/fresh.ts"; console.log((await placeFresh("sample", undefined, undefined, "codex"))?.name ?? "here", (await placeFresh("sample", undefined, undefined, "${
      LOGIN
    }"))?.name ?? "here");`;
    const gpt =
      'import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(["sample", "--host", "runner", "--model", "gpt"]);';
    const there = { FAKE_ACTIVE: JSON.stringify([{ name: "gpt-there", login: "codex", host: "x" }]) };
    const reserved = { ANA_HOSTS: JSON.stringify([{ ...made.host, packs: ["sample"] }]) };
    const mixed =
      'import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(["sample", "--host", "runner", "--", "--solver", "openai-codex/gpt-6.1-sol"]);';
    const plain = { ...there, CLAUDE_CODE_OAUTH_TOKEN: "fixture" };
    const [r1, r2, named, r4, r5, r6, r7] = await Promise.all([
      made.runAsync(place, reserved),
      made.runAsync(place, { ...reserved, ...there }),
      made.runAsync(gpt, there),
      made.runAsync(gpt),
      made.runAsync(mixed, plain),
      made.runAsync(mixed, { CLAUDE_CODE_OAUTH_TOKEN: "fixture" }),
      made.runAsync(gpt, { ...there, ANA_LOGIN_RUNS: "codex:2" }),
    ]);
    expect(r1.out.trim()).toBe("runner runner");
    expect(r2.err).toContain("no host has room");
    expect(named.code).toBe(1);
    expect(named.err).toContain("runner carries 1 live codex run(s), at most 1 per host");
    expect(r4.out).toContain("nothing is launched without --yes");
    expect(r5.err).toContain("runner carries 1 live codex run(s)");
    expect(r6.out).toContain("nothing is launched without --yes");
    expect(r7.out).toContain("nothing is launched without --yes");
  });

  it("keeps a reserved pack on its host, and every other pack off it, chosen or named", async () => {
    const made = fixture();
    const hosts = JSON.stringify([{ ...made.host, packs: ["truss"] }]);
    const code =
      'import { placeFresh, takes } from "REPOSITORY/tools/runs/fresh.ts"; import { hostsOf } from "REPOSITORY/tools/runs/host-config.ts"; const [runner] = hostsOf(); console.log((await placeFresh("truss"))?.name ?? "here", (await placeFresh("sample"))?.name ?? "here", takes(undefined, "truss"), takes(runner, "sample"), takes(undefined, "sample"));';
    const full = JSON.stringify(["one", "two"].map((name) => ({ name, login: null, host: made.host.name })));
    const [ok, blocked, bad] = await Promise.all([
      made.runAsync(code, { ANA_HOSTS: hosts }),
      made.runAsync(code, { ANA_HOSTS: hosts, FAKE_ACTIVE: full }),
      made.runAsync(code, { ANA_HOSTS: JSON.stringify([{ ...made.host, packs: ["../x"] }]) }),
    ]);
    expect(ok.out.trim()).toBe("runner here false false true");
    expect(blocked.err).toContain("no host has room");
    expect(bad.err).toContain("packs takes a list of pack names");
  });

  it("checks Codex auth readiness without printing secrets", async () => {
    const codexFixture = fixture();
    const localCodex =
      'import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(["sample", "--host", "here", "--model", "opus,opus,gpt,opus"]);';
    const remoteCodex =
      'import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(["sample", "--host", "runner", "--model", "gpt"]);';
    const missingHome = join(codexFixture.root, "no-codex-home");
    const agyEnv = { ANA_ANTIGRAVITY_CLI: join(codexFixture.root, "no-agy-bin") };
    const [missingLocalDry, missingRemoteDry, unknownRemoteDry, codexCli, removedFlag, agyDry, agyCli] =
      await Promise.all([
        codexFixture.runAsync(localCodex, { CLAUDE_CODE_OAUTH_TOKEN: "fixture", CODEX_HOME: missingHome }),
        codexFixture.runAsync(remoteCodex, { FAKE_EXECUTE: "1", FAKE_RUN_CLI: "1", CODEX_HOME: missingHome }),
        codexFixture.runAsync(remoteCodex),
        codexFixture.runScriptAsync("tools/runs/cli.ts", ["active", "--here", "--codex"], {
          CODEX_HOME: missingHome,
        }),
        codexFixture.runAsync(
          'import { fresh } from "REPOSITORY/tools/runs/fresh.ts"; await fresh(["sample", "--host", "runner", "--", "--admit-judge"]);',
        ),
        codexFixture.runAsync(localCodex.replace("opus,opus,gpt,opus", "agy"), agyEnv),
        codexFixture.runScriptAsync("tools/runs/cli.ts", ["active", "--here", "--antigravity"], agyEnv),
      ]);
    expect(missingLocalDry.code).toBe(1);
    expect(missingLocalDry.err).toContain("Codex login on this host is missing");
    expect(missingLocalDry.out).not.toContain("nothing is done without --yes");
    expect(missingRemoteDry.code).toBe(1);
    expect(missingRemoteDry.err).toContain("Codex login on runner is missing");
    expect(missingRemoteDry.out).not.toContain("nothing is launched without --yes");
    expect(unknownRemoteDry.code).toBe(0);
    expect(unknownRemoteDry.err).toContain(
      "warning: could not verify Codex login on runner (no recognised answer)",
    );
    expect(unknownRemoteDry.out).toContain("nothing is launched without --yes");
    expect(codexCli.code).toBe(0);
    expect(codexCli.out.trim()).toBe('"missing"');
    expect(removedFlag.code).toBe(1);
    expect(removedFlag.err).toContain("--admit-judge was removed");
    expect([agyDry.code, agyCli.code, agyCli.out.trim()]).toEqual([1, 0, '"missing"']);
    expect(agyDry.err).toContain("Antigravity CLI on this host is missing");
  });

  it("restricts automatic placement to ANA_RUN_HOSTS while defaulting to all and letting --host override", async () => {
    const made = fixture();
    const place =
      'import { placeFresh } from "REPOSITORY/tools/runs/fresh.ts"; console.log((await placeFresh("sample"))?.name ?? "here");';
    const explicit =
      'import { freshHost } from "REPOSITORY/tools/runs/fresh.ts"; console.log(freshHost("sample", [], "here", undefined)?.name ?? "here");';
    const full = JSON.stringify(["one", "two"].map((name) => ({ name, login: null, host: made.host.name })));
    const [allPool, runnerOnly, hereOnly, runnerFull, override, unknown, empty] = await Promise.all([
      made.runAsync(place, { ANA_RUN_HOSTS: "all" }),
      made.runAsync(place, { ANA_RUN_HOSTS: made.host.name }),
      made.runAsync(place, { ANA_RUN_HOSTS: "here" }),
      made.runAsync(place, { ANA_RUN_HOSTS: made.host.name, FAKE_ACTIVE: full }),
      made.runAsync(explicit, { ANA_RUN_HOSTS: made.host.name }),
      made.runAsync(place, { ANA_RUN_HOSTS: "missing-host" }),
      made.runAsync(place, { ANA_RUN_HOSTS: "here," }),
    ]);
    expect(allPool.code).toBe(0);
    expect(["here", made.host.name]).toContain(allPool.out.trim());
    expect(runnerOnly.out.trim()).toBe(made.host.name);
    expect(hereOnly.out.trim()).toBe("here");
    expect(runnerFull.code).toBe(1);
    expect(runnerFull.err).toContain("no host has room");
    expect(override.code).toBe(0);
    expect(override.out.trim()).toBe("here");
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('ANA_RUN_HOSTS takes "all" or configured host names');
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('ANA_RUN_HOSTS takes "all" or configured host names');
  });

  it("seats the standard gpt, astra, and legacy gpt-6.2-astra aliases with their default efforts", async () => {
    const { seats } = await import("../tools/runs/fresh.ts");
    for (const [alias, id, efforts] of [
      ["gpt", "openai-codex/gpt-6.2-sol", ["high", "high", "medium", "medium"]],
      ["astra", "openai-codex/gpt-6.3-astra", ["medium", "medium", "low", "low"]],
      ["gpt-6.2-astra", "openai-codex/gpt-6.2-astra", ["high", "high", "medium", "medium"]],
    ] as const) {
      expect(seats(alias, undefined)).toEqual({
        label: alias,
        seated: [
          "--builder",
          id,
          "--builder-effort",
          efforts[0],
          "--examiner",
          id,
          "--examiner-effort",
          efforts[1],
          "--reviewer",
          id,
          "--reviewer-effort",
          efforts[2],
          "--solver",
          id,
          "--solver-effort",
          efforts[3],
        ],
      });
    }
  });
});
