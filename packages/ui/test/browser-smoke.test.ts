import { afterAll, beforeAll, expect as bunExpect, describe, test } from "bun:test";
import type { Page } from "@playwright/test";
import { rmSync } from "../../../src/meta/filesystem.ts";
import { dirname, join } from "../../../src/meta/path.ts";
import { capturedExecPath, capturedSpawn } from "../../../src/meta/process.ts";
import { decodeOutput, killProcessGroupId, runSync } from "../../../src/meta/subprocess.ts";
import { PANES } from "../src/route.ts";
import {
  accessibilityViolations,
  drawn,
  expect,
  expectQuiet,
  keepAnswers,
  launchBrowser,
  openPage,
  PHONE,
  type Served,
  serveFixture,
} from "./browser.ts";
import { answersOver, MARKERS } from "./fixture-campaign.ts";

let served: Served;

beforeAll(async () => {
  served = await serveFixture();
});
afterAll(async () => {
  await served.stop();
});

async function shown(page: Page, query: string): Promise<string> {
  await page.goto(served.url(`campaign=${encodeURIComponent(served.fixture.key)}&${query}`));
  await expect.poll(() => drawn(page)).toBe("settled");
  return page.locator("body").innerText();
}

test("in the default tier shows and receives nothing of the exam side on any pane, move, solve or task", async () => {
  const { fixture } = served;
  const { moves } = answersOver(fixture.root, "default").campaign(fixture.key);
  await using browser = await launchBrowser();
  const opened = await openPage(browser, "about:blank");
  const { page } = opened;
  const read = await keepAnswers(page);
  const solves = [
    fixture.practiceSolve,
    fixture.heldOutSolve,
    fixture.ruledSolve,
    fixture.unreportedSolve,
    ...fixture.withheld,
  ];
  const queries = [
    ...PANES.map((pane) => `pane=${pane}`),
    ...moves.map((move) => `pane=moves&move=${String(move.index)}`),
    ...solves.map((solve) => `pane=moves&solve=${solve}`),
    `pane=tasks&task=${fixture.disputed}`,
    ...Object.values(fixture.harnesses).map((digest) => `harness=${digest}`),
  ];
  const texts: string[] = [];
  for (const query of queries) {
    texts.push(await shown(page, query));
    if (query === "pane=campaign") {
      const tasks = page.getByRole("button", { name: "Tasks", exact: true });
      await tasks.click();
      await expect(tasks).toHaveAttribute("aria-current", "page");
      await page.goBack();
      await expect(page.getByRole("button", { name: "Campaign", exact: true })).toHaveAttribute(
        "aria-current",
        "page",
      );
    }
  }
  expect(read.length).toBeGreaterThan(queries.length);
  const pages = texts.join("\n");
  expect([fixture.practiceSolve, fixture.heldOutSolve].filter((solve) => !pages.includes(solve))).toEqual([]);
  for (const marker of Object.values(MARKERS)) {
    expect(texts.filter((text) => text.includes(marker))).toEqual([]);
    expect(read.filter((body) => body.includes(marker))).toEqual([]);
  }
  expectQuiet(opened);
  await opened.context.close();
}, 120_000);

test("fits every pane to a phone's width and breaks no WCAG 2.2 AA rule there", async () => {
  await using browser = await launchBrowser();
  const opened = await openPage(browser, "about:blank", PHONE);
  const { page } = opened;
  for (const pane of PANES) {
    await shown(page, `pane=${pane}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect([pane, Math.max(0, overflow)]).toEqual([pane, 0]);
    expect([pane, await accessibilityViolations(page, "main")]).toEqual([pane, []]);
  }
  expectQuiet(opened);
  await opened.context.close();
}, 120_000);

describe("serve.ts", () => {
  const naming = (root: string): number[] =>
    decodeOutput(runSync(["ps", "-axo", "pid=,args="]).stdout)
      .split("\n")
      .filter((row) => row.includes(root))
      .map((row) => Number.parseInt(row, 10));

  test("ends with the test that started it when that test is killed before it stops the server", async () => {
    const helper = JSON.stringify(join(import.meta.dir, "browser.ts"));
    const parent = capturedSpawn(
      [
        capturedExecPath,
        "-e",
        `const { serveFixture } = await import(${helper});\nconsole.log((await serveFixture()).fixture.root);\nawait Bun.sleep(600_000);`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    let root = "";
    try {
      const reader = parent.stdout.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      root = text.split("\n")[0]?.trim() ?? "";
      bunExpect(root).toStartWith("/");
      bunExpect(root).toContain("ana-ui-browser-");
      bunExpect(naming(root).length).toBeGreaterThan(0);
      parent.kill("SIGKILL");
      await parent.exited;
      const until = performance.now() + 10_000;
      while (naming(root).length > 0 && performance.now() < until) await Bun.sleep(100);
      bunExpect(naming(root)).toEqual([]);
    } finally {
      parent.kill("SIGKILL");
      if (root.includes("ana-ui-browser-")) {
        for (const pid of naming(root)) killProcessGroupId(pid, "SIGKILL");
        rmSync(dirname(root), { recursive: true, force: true });
      }
    }
  }, 40_000);
});
