import { afterAll, beforeAll, expect as bunExpect, describe, test } from "bun:test";
import type { Page } from "@playwright/test";
import { append, read } from "#src/kernel/log.ts";
import { mkdirSync, rmSync, writeFileSync } from "#src/meta/filesystem.ts";
import { dirname, join } from "#src/meta/path.ts";
import { capturedExecPath, capturedSpawn } from "#src/meta/process.ts";
import { decodeOutput, killProcessGroupId, runSync } from "#src/meta/subprocess.ts";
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

async function shown(page: Page, query: string, from = served, name = from.fixture.name): Promise<string> {
  const key = from.fixture.key.replace(from.fixture.name, name);
  await page.goto(from.url(`campaign=${encodeURIComponent(key)}&${query}`));
  await expect.poll(() => drawn(page)).toBe("settled");
  return page.locator("body").innerText();
}

test("in the default tier shows and receives nothing of the exam side on any pane, move, solve or task", async () => {
  const { fixture } = served;
  const { moves } = answersOver(fixture.root, "default").campaign(fixture.key);
  await using browser = await launchBrowser();
  const opened = await openPage(browser, "about:blank");
  const { page } = opened;
  const answers = await keepAnswers(page);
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
  expect(answers.length).toBeGreaterThan(queries.length);
  const pages = texts.join("\n");
  expect([fixture.practiceSolve, fixture.heldOutSolve].filter((solve) => !pages.includes(solve))).toEqual([]);
  for (const marker of Object.values(MARKERS)) {
    expect(texts.filter((text) => text.includes(marker))).toEqual([]);
    expect(answers.filter((body) => body.includes(marker))).toEqual([]);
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

test("opens files, differences, events and rulings on the exam side, by mouse and by keys", async () => {
  const exam = await serveFixture("--exam-side");
  try {
    const { fixture } = exam;
    const { a, b } = fixture.harnesses;
    const broken = join(dirname(dirname(fixture.log)), "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, "log.jsonl"), "{\n{}\n");
    await using browser = await launchBrowser();
    const opened = await openPage(browser, "about:blank");
    const { page, context } = opened;
    const inspector = page.locator(".ana-inspector");
    const at = (key: string) => new URL(page.url()).searchParams.get(key);

    await shown(page, `harness=${a}&file=agent/BUILT_AGENTS.md`, exam);
    await expect(inspector).toContainText("agent/BUILT_AGENTS.md");
    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0);
    await shown(page, `harness=${b}&diff=${a}`, exam);
    await expect(inspector.locator(".is-add")).toHaveCount(2);
    const checked = read(fixture.log).findIndex(({ kind }) => kind === "checker.read");
    await shown(page, `pane=log&event=${String(checked)}`, exam);
    await expect(inspector).toContainText("checker.read");
    expect(await shown(page, `pane=moves&solve=${fixture.ruledSolve}`, exam)).toContain(MARKERS.check);

    await context.grantPermissions(["clipboard-write"]);
    await shown(page, `harness=${b}`, exam);
    await page.locator(".ana-hash").first().click();
    await expect(page.locator(".ana-hash.is-copied")).toHaveCount(1);
    await page.locator(".ana-harness-select[aria-current]").press("ArrowLeft");
    await expect.poll(() => at("harness")).toBe(a);

    await page.locator(".ana-comparisons-tick").first().click();
    await expect.poll(() => at("pane")).toBe("moves");
    await page.goBack();
    const charts = page.locator(".recharts-wrapper");
    await expect(charts).toHaveCount(5);
    for (const chart of await charts.all()) {
      await expect.poll(() => drawn(page)).toBe("settled");
      await chart.hover();
      await chart.hover({ position: { x: 400, y: 80 } });
      await expect(chart.locator(".recharts-tooltip-wrapper")).not.toBeEmpty();
      await chart.click({ position: { x: 400, y: 80 } });
      await expect.poll(() => at("pane")).toBe("moves");
      await page.goBack();
    }

    await shown(page, "pane=moves", exam);
    await page.getByRole("button", { name: "r-1", exact: true }).click();
    await expect.poll(() => at("move")).not.toBeNull();
    await page.getByRole("button", { name: "Candidate solves" }).click();
    await page
      .getByRole("button", { name: /^valid, solve/u })
      .first()
      .click();
    await expect.poll(() => at("solve")).not.toBeNull();
    await page.goBack();
    await page.getByRole("button", { name: "Back to timeline" }).click();
    await expect.poll(() => at("move")).toBeNull();

    const picker = page.getByRole("combobox", { name: "Campaign" });
    await picker.press("u");
    await page.keyboard.type("nits");
    await page.keyboard.press("Enter");
    await expect(picker).toContainText("units");
    await picker.press("ArrowDown");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await picker.click();
    await page.getByRole("option", { name: "early" }).click();
    await expect(picker).toContainText("early");

    expect(await shown(page, "pane=campaign", exam, "early")).toContain("No comparison yet");
    await page.getByRole("button", { name: "Where this comes from" }).click();
    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.locator(".ana-callout")).toHaveCount(0);

    const log = await shown(page, "pane=log", exam);
    const events = read(fixture.log).length;
    expect(log).not.toContain(`#${String(events)}`);
    append(fixture.log, "campaign.move", { move: "examine", why: "written while the page is open" });
    await expect(page.getByRole("button", { name: `#${String(events)}`, exact: true })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 300));
    await page.reload();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(300);
    expectQuiet(opened);
    await shown(page, `harness=${b}&file=none.txt`, exam);
    await expect(inspector.locator(".ana-callout--bad")).toHaveCount(1);
    expect(await shown(page, "pane=moves&solve=s-none", exam)).toContain("s-none");
    await context.close();
  } finally {
    await exam.stop();
  }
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
