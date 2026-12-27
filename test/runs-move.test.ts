import { afterAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { hostname } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { move } from "../tools/runs/move.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";
import { writeReceipt } from "../tools/runs/receipt.ts";
import { Misused } from "../tools/runs/host-config.ts";
import { lay } from "./helpers/lay.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function seedMove() {
  const made = fakeHosts();
  roots.push(made.root);
  const folder = join(made.main, ".ana", "d2", "seed");
  lay(folder, { "log.jsonl": "", "seed.json": "{}", "notes.txt": "keep the whole folder" });
  const into = join(made.root, "anabasis-seed", ".ana", "d2", "seed");
  const run = (
    flags: readonly string[],
    extra: Record<string, string> = {},
    end = ["--to", made.host.name],
  ) =>
    made.runAsync(
      `import { move } from "REPOSITORY/tools/runs/move.ts"; await move(${JSON.stringify(["seed", ...end, "--yes", ...flags])});`,
      { FAKE_EXECUTE: "1", FAKE_RUN_CLI: "1", ...extra },
    );
  return { ...made, folder, into, move: run };
}

describe.concurrent("moving a campaign to another machine", () => {
  it("refuses an unheld seed with no continuation flags before copying or pausing", async () => {
    const made = seedMove();
    const result = await made.move([]);
    expect(result.code).toBe(1);
    expect(existsSync(made.folder)).toBe(true);
    expect(existsSync(made.into)).toBe(false);
    expect(made.recorded().filter(({ tool }) => tool === "rsync")).toHaveLength(0);
    expect(made.recorded().some(({ tool }) => tool === "ps")).toBe(false);
  });

  it("counts room against the receipt's login unless --login names another", async () => {
    const made = seedMove();
    writeReceipt(join(made.folder, "log.jsonl"), "run-1", {
      at: new Date().toISOString(),
      pid: 42,
      flags: ["--project", "kept-project"],
      envFile: null,
      commit: made.commit,
      dirty: false,
      load: 0,
      cores: 2,
      login: "3",
    });
    const capped = { ANA_LOGIN_RUNS: "3:0" };
    const kept = await made.move(["--hold"], capped);
    expect(kept.code).toBe(1);
    expect(kept.err).toContain("login 3");
    expect(existsSync(made.folder)).toBe(true);
    expect((await made.move(["--hold", "--login", "2"], capped)).code).toBe(0);
    expect(existsSync(made.folder)).toBe(false);
  });

  it("refuses a destination that lacks the run's login before anything is paused or copied", async () => {
    const made = seedMove();
    writeReceipt(join(made.folder, "log.jsonl"), "run-1", {
      at: new Date().toISOString(),
      pid: 42,
      flags: ["--project", "kept-project"],
      envFile: null,
      commit: made.commit,
      dirty: false,
      load: 0,
      cores: 2,
      login: "3",
    });
    const refused = await made.move([]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("login 3 must be carried");
    const capped = await made.move(["--hold", "--login", "2"], { ANA_LOGIN_RUNS: "2:0" });
    expect(capped.code).toBe(1);
    expect(capped.err).toContain("login 2 is at its live-run cap");
    expect(existsSync(made.folder)).toBe(true);
    expect(existsSync(made.into)).toBe(false);
    expect(made.recorded().some(({ tool }) => tool === "rsync")).toBe(false);
  });

  it("refuses a destination of another system whose kept harness holds a program it cannot run", async () => {
    const made = seedMove();
    const tree = join(made.folder, "states", "a".repeat(64), ".toolchain");
    lay(tree, { "tool": Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 0x01]) });
    const slice = (cpu: number) => [0x01, 0, 0, cpu, ...Array.from({ length: 28 }, () => 0)];
    writeFileSync(
      join(tree, "universal"),
      Buffer.from([0xca, 0xfe, 0xba, 0xbf, 0, 0, 0, 2, ...slice(0x0c), ...slice(0x07)]),
    );
    writeFileSync(join(made.root, "bin", "uname"), `#!/bin/sh\necho "\${FAKE_UNAME:-Darwin arm64}"\n`, {
      mode: 0o755,
    });
    const fleet = { [made.host.ssh]: { env: { FAKE_UNAME: "Linux x86_64" } } };
    const refused = await made.move(["--hold"], { FAKE_FLEET: JSON.stringify(fleet) });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("cannot run");
    expect(refused.err).toContain("tool (a Mach-O binary)");
    expect(refused.err).toContain("universal (a Mach-O binary)");
    expect(existsSync(made.folder)).toBe(true);
    expect(existsSync(made.into)).toBe(false);
    const intel = { [made.host.ssh]: { env: { FAKE_UNAME: "Darwin x86_64" } } };
    const onIntel = await made.move(["--hold"], { FAKE_FLEET: JSON.stringify(intel) });
    expect(onIntel.err).toContain("tool (a Mach-O binary for another architecture)");
    expect(onIntel.err).not.toContain("universal");
    const same = { [made.host.ssh]: { env: { FAKE_UNAME: "Darwin arm64" } } };
    expect((await made.move(["--hold"], { FAKE_FLEET: JSON.stringify(same) })).err).not.toContain(
      "cannot run",
    );
  });
});

describe.concurrent("recovering interrupted moves", () => {
  it("refuses a destination holding more of the log than the source, giving recovery paths", async () => {
    const made = seedMove();
    const failed = await made.move(["--hold"], { FAKE_TRANSFER_FAIL: "1" });
    expect(failed.code).toBe(1);
    expect(readFileSync(join(made.into, "log.jsonl"), "utf8")).toBe("partial");
    const retry = await made.move(["--hold"]);
    expect(retry.code).toBe(1);
    for (const fact of [made.folder, made.into, "runner", "git -C", "worktree remove"]) {
      expect(retry.err).toContain(fact);
    }
    expect(readFileSync(join(made.into, "log.jsonl"), "utf8")).toBe("partial");
    expect(existsSync(made.folder)).toBe(true);
    expect(made.recorded().filter(({ tool }) => tool === "rsync")).toHaveLength(1);
  });

  it("goes on with a move whose copy failed, from the worktree it left at the same commit", async () => {
    const made = seedMove();
    const log = '{"kind":"campaign.word","at":"2026-11-09T00:00:00.000Z","data":{}}\n';
    writeFileSync(join(made.folder, "log.jsonl"), log);
    expect((await made.move(["--hold"], { FAKE_TRANSFER_FAIL: "1" })).code).toBe(1);
    expect(existsSync(made.folder)).toBe(true);
    const dirty = await made.move(["--hold"], { FAKE_DIRTY: " M tracked.ts" });
    expect(dirty.code).toBe(1);
    expect(existsSync(made.folder)).toBe(true);
    expect(made.recorded().filter(({ tool }) => tool === "rsync")).toHaveLength(1);
    const retry = await made.move(["--hold"]);
    expect(retry.err).toBe("");
    expect(retry.code).toBe(0);
    expect(readFileSync(join(made.into, "log.jsonl"), "utf8")).toBe(log);
    expect(readFileSync(join(made.into, "notes.txt"), "utf8")).toBe("keep the whole folder");
    expect(existsSync(made.folder)).toBe(false);
    expect(
      made
        .recorded()
        .filter(
          ({ tool, args }) =>
            tool === "git" && args.includes("add") && args.includes(join(made.root, "anabasis-seed")),
        ),
    ).toHaveLength(1);
  });

  it("leaves no relay stage behind when a copy between two hosts fails", async () => {
    const made = seedMove();
    const other = { ...made.host, name: "other", ssh: "fake-other" };
    const temporary = join(made.root, "tmp");
    mkdirSync(temporary);
    const failed = await made.move(
      ["--hold", "--", "--project", "fixture"],
      { ANA_HOSTS: JSON.stringify([made.host, other]), FAKE_TRANSFER_FAIL: "1", TMPDIR: temporary },
      ["--from", made.host.name, "--to", other.name],
    );
    expect(failed.code).toBe(1);
    expect(readdirSync(temporary).filter((entry) => entry.startsWith("ana-move-"))).toEqual([]);
    expect(existsSync(made.folder)).toBe(true);
    const stale = join(temporary, "ana-move-seed");
    lay(stale, { "superseded": "from an interrupted relay" });
    const archived = join(made.main, "data", "runs", made.host.name, "seed");
    lay(archived, { "log.jsonl": "" });
    const retry = await made.move(
      ["--hold"],
      { ANA_HOSTS: JSON.stringify([made.host, other]), TMPDIR: temporary },
      ["--from", made.host.name, "--to", other.name],
    );
    expect(retry.code).toBe(0);
    expect(existsSync(join(made.into, "superseded"))).toBe(false);
    expect(existsSync(archived)).toBe(false);
    expect(
      readdirSync(join(made.main, ".ana", "moved")).filter((entry) => entry.startsWith("seed-")),
    ).toHaveLength(2);
  });

  it("points a retry to the destination after the source has been set aside", async () => {
    const made = seedMove();
    expect((await made.move(["--hold"])).code).toBe(0);
    const retry = await made.move(["--hold"]);
    expect(retry.code).toBe(1);
    for (const fact of [made.into, "runner", "runs continue seed", ".ana/moved/"]) {
      expect(retry.err).toContain(fact);
    }
    expect(readFileSync(join(made.into, "notes.txt"), "utf8")).toBe("keep the whole folder");
    expect(made.recorded().filter(({ tool }) => tool === "rsync")).toHaveLength(1);
  });

  it("holds an ablation-paused run on move even without --hold", async () => {
    const made = seedMove();
    writeReceipt(join(made.folder, "log.jsonl"), "run-1", {
      at: new Date().toISOString(),
      pid: 42,
      flags: ["--project", "kept-project"],
      envFile: null,
      commit: made.commit,
      dirty: false,
      load: 0,
      cores: 2,
    });
    const at = new Date().toISOString();
    writeFileSync(
      join(made.folder, "log.jsonl"),
      `${JSON.stringify({ at, kind: "campaign.word", data: { word: "pause", after: "ablation", why: "ablation" } })}\n`,
    );
    const moved = await made.move([]);
    expect(moved.code).toBe(0);
    expect(moved.out).toContain("held (reached --ablation pause)");
    expect(existsSync(made.folder)).toBe(false);
    expect(existsSync(join(made.into, "log.jsonl"))).toBe(true);

    const resumed = seedMove();
    writeReceipt(join(resumed.folder, "log.jsonl"), "run-2", {
      at,
      pid: 42,
      flags: ["--project", "kept-project"],
      envFile: null,
      commit: resumed.commit,
      dirty: false,
      load: 0,
      cores: 2,
    });
    writeFileSync(
      join(resumed.folder, "log.jsonl"),
      `${[
        { at, kind: "campaign.word", data: { word: "pause", after: "ablation", why: "ablation" } },
        { at, kind: "build.turn", data: { session: "b-1", turn: 2 } },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n")}\n`,
    );
    const continued = await resumed.move([], { FAKE_RUN_CLI: "0" });
    expect(continued.code).toBe(0);
    expect(continued.out).not.toContain("held (reached --ablation pause)");
    expect(
      resumed.recorded().some(({ tool, args }) => tool === "host-bun" && args.includes("continue")),
    ).toBe(true);
  });

  it("refuses a move to where the campaign is, asking no host", async () => {
    const own = hostname().split(".")[0] ?? "";
    for (const flags of [["--to", "here"], ["--to", own], ["--from", own, "--to", "here"], []]) {
      await expect(move(["c", ...flags])).rejects.toBeInstanceOf(Misused);
    }
  });
});
