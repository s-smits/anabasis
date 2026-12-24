import { cpSync, mkdtempSync, readFileSync, rmSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedSpawn } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";

import { afterAll, describe, expect, it } from "bun:test";

import { fakeBun, gatesRun, logLines } from "./helpers/fake-bun.ts";
import { gatedRepo, gitAt, grown, short } from "./helpers/gated-repo.ts";
import { lay } from "./helpers/lay.ts";
import { waitFor } from "./helpers/processes.ts";

const hook = join(import.meta.dir, "..", ".githooks", "pre-push");
const fixture = mkdtempSync(join(tmpdir(), "ana-pre-push-"));
const template = join(fixture, "template");
const ABSENT = "0".repeat(40);
const VERIFY = { ANA_PUSH_VERIFY: "1" };
const STATIC = [
  "install --frozen-lockfile",
  "run format:check",
  "run secrets",
  "run typecheck",
  "run lint -- --strict",
  "tools/loc/source-policy.ts",
  "run simplify -- --gate",
];
const { base, docs, source, second } = gatedRepo(template);

afterAll(() => rmSync(fixture, { recursive: true, force: true }));

function sandbox() {
  const dir = mkdtempSync(join(fixture, "box-"));
  const [work, bin] = [join(dir, "work"), join(dir, "bin")];
  const [log, ghLog] = [join(dir, "gates.log"), join(dir, "gh.log")];
  cpSync(template, work, { recursive: true });
  const gh = `#!/bin/sh\necho "$*" >> "${ghLog}"\ncase "$*" in "pr list"*) printf '%s\\n' "\${ANA_FAKE_PULLS:-[]}" ;; *"/status --jq"*) echo 0 ;; esac\n`;
  lay(bin, { gh: [gh, 0o755] });
  const fake = fakeBun(bin, log);
  return {
    git: gitAt(work),
    grown: (from: string, files: Readonly<Record<string, string>>, onto = from) =>
      grown(work, from, files, onto),
    gates: () => gatesRun(log),
    clear: () => {
      for (const path of [log, ghLog]) rmSync(path, { force: true });
    },
    stepsOver: (sha: string): string[] =>
      logLines(log).flatMap((row) => (row.startsWith(`${sha}\t`) ? [row.split("\t")[1] ?? ""] : [])),
    ghCalls: () => logLines(ghLog),
    pushes: async (
      status: number,
      updates: readonly string[],
      env: Record<string, string> = {},
      to = "origin",
    ): Promise<string> => {
      const child = capturedSpawn(["sh", hook, to, "fixture-remote"], {
        cwd: work,
        stdin: new TextEncoder().encode(`${updates.join("\n")}\n`),
        stdout: "ignore",
        stderr: "pipe",
        env: { ...Bun.env, ANA_GATE_FRESH: "", ...fake, ...env },
      });
      const said = await new Response(child.stderr).text();
      expect(await child.exited, said).toBe(status);
      return said;
    },
  };
}

const update = (local: string, remote: string, branch = "topic"): string =>
  `refs/heads/${branch} ${local} refs/heads/${branch} ${remote}`;

describe.concurrent("pre-push", () => {
  it("runs no gate step for documentation, for plain source or for a deleted branch", async () => {
    const { gates, pushes } = sandbox();
    expect(await pushes(0, [update(docs, base)])).toContain("documentation only");
    await pushes(0, [update(second, docs)]);
    await pushes(0, [update(ABSENT, second)]);
    expect(gates()).toEqual([]);
  });

  const key = ["AKIA", "5J3KLMNOPQRSTUVW"].join("");
  it.each<[string, Record<string, string>, above: Record<string, string> | null, (sha: string) => string]>([
    [
      "whitespace in source below the head",
      { "spaced.ts": "x \n" },
      { "c.ts": "c" },
      (sha) => `git diff --check fails on ${short(sha)}. Nothing was pushed.`,
    ],
    [
      "whitespace in documentation below the head",
      { "NOTES.md": "x \n" },
      { "NEXT.md": "next" },
      (sha) => `git diff --check fails on ${short(sha)}. Nothing was pushed.`,
    ],
    [
      "a file bun fmt would rewrite at the head, whatever the working tree holds",
      { "loose.ts": "export const loose = {a:1}\n" },
      null,
      (sha) => `bun fmt would rewrite ${short(sha)}:loose.ts`,
    ],
    [
      "a credential-shaped literal, also in documentation a later commit removes",
      { "NOTES.md": `aws: "${key}"\n` },
      {},
      () => "NOTES.md:1: ",
    ],
  ])("refuses %s, before any gate step", async (_what, files, above, says) => {
    const { grown: grow, gates, pushes } = sandbox();
    const faulty = grow(docs, files);
    const kept = above !== null && Object.keys(above).length > 0;
    const head = above === null ? faulty : grow(kept ? faulty : docs, above, faulty);
    expect(await pushes(1, [update(head, docs)])).toContain(says(faulty));
    expect(gates()).toEqual([]);
  });

  it("gives the pushed head its static steps and the tests near its own change where the push asks", async () => {
    const { gates, stepsOver, clear, pushes } = sandbox();
    await pushes(0, [update(second, docs)], VERIFY);
    expect(gates()).toEqual([`${second} -`]);
    const steps = stepsOver(second);
    expect(steps.slice(0, 3)).toEqual(STATIC.slice(0, 3));
    expect(steps.slice(3).toSorted()).toEqual(STATIC.slice(3).toSorted());
    clear();
    await pushes(0, [update(source, docs)], VERIFY);
    expect(gates()).toEqual([`${source} test/owner.test.ts`]);
  });

  it("refuses a push whose head fails the strict lint, and names the step and its log", async () => {
    const { pushes } = sandbox();
    const said = await pushes(1, [update(second, docs)], { ...VERIFY, ANA_FAKE_FAIL: `${second} lint` });
    const [says = "", log = ""] = (said.trimEnd().split("\n").at(-1) ?? "").split(" Log: ");
    expect(says).toBe(`pre-push: ${short(second)} FAILS lint ON ITS OWN. Nothing was pushed.`);
    expect(readFileSync(log, "utf8")).toContain("gate: step lint failed (exit 1)");
  });

  it("marks pending the pushed head and the open pull requests stacked above it once its checks pass", async () => {
    const { grown: grow, ghCalls, clear, pushes } = sandbox();
    const pull = (number: number, head: string, onto: string) => ({
      number,
      headRefName: head,
      baseRefName: onto,
      headRefOid: head.padEnd(40, "0"),
      isDraft: true,
      labels: [],
    });
    const open = {
      ANA_FAKE_PULLS: JSON.stringify([
        pull(1, "topic", "main"),
        pull(2, "above", "topic"),
        pull(3, "higher", "above"),
        pull(4, "beside", "main"),
      ]),
    };
    const pending = (): string[] =>
      ghCalls().flatMap(
        (call) => /statuses\/(\w+) -f state=pending -f context=mergeable /u.exec(call)?.[1] ?? [],
      );
    expect(await pushes(0, [update(second, docs)], open, "fixture-remote")).not.toContain("marked pending");
    expect(await pushes(0, [update(second, docs)], open)).toContain("marked pending");
    await waitFor(() => pending().length >= 3);
    expect(pending()).toEqual([second, "above".padEnd(40, "0"), "higher".padEnd(40, "0")]);
    clear();
    await pushes(1, [update(grow(docs, { "spaced.ts": "x \n" }), docs)], open);
    await Bun.sleep(300);
    expect(ghCalls()).toEqual([]);
  });

  it("checks only the pushed heads no other pushed head holds", async () => {
    const { grown: grow, gates, pushes } = sandbox();
    const gone = { "gone.txt": "gone" };
    const oldSource = grow(source, gone, grow(docs, gone, grow(base, gone)));
    const oldSecond = grow(second, gone, oldSource);
    const extra = { "extra.ts": "export const extra = 1;\n" };
    const edited = grow(source, extra, docs);
    const replayed = grow(second, extra, edited);
    const beside = grow(source, { "beside.ts": "export const beside = 1;\n" });
    await pushes(
      0,
      [update(edited, oldSource, "parent"), update(replayed, oldSecond), update(beside, ABSENT, "beside")],
      VERIFY,
    );
    expect(gates()).toEqual([`${replayed} -`, `${beside} -`]);
  });
});
