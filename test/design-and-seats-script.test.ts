import { afterAll, describe, expect, it } from "bun:test";
import { absentFrom, seatLines, SEATS, seatsOf } from "#skills/design-and-seats/scripts/seat-view.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-seat-view-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const REPO = join(import.meta.dir, "..");

function tree(files: Readonly<Record<string, string>>): string {
  const at = mkdtempSync(join(root, "tree-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  }
  return at;
}

const graph =
  (edges: Readonly<Record<string, readonly string[]>>) =>
  (file: string): readonly string[] =>
    edges[file] ?? [];
const runLine = (lines: readonly string[]) =>
  (lines.find((line) => line.startsWith("run: bun run test -- ")) ?? "").split(" ").slice(5);

describe("the seat view", () => {
  it("selects a seat's wall tests when one changes and selects none for unrelated files", () => {
    const [test = { file: "" }] = SEATS.Referee.tests;
    const touched = seatLines([test.file], seatsOf([test.file], graph({})));
    expect(runLine(touched)).toStrictEqual([test.file]);
    const none = seatLines(
      ["docs/plan.md", "src/meta/text.ts"],
      seatsOf(["docs/plan.md", "src/meta/text.ts"], graph({})),
    );
    expect(runLine(none)).toStrictEqual([]);
    expect(none.some((line) => line.includes("src 1") && line.includes("docs 1"))).toBe(true);
  });

  it("validates current owners and wall tests and reports missing or renamed entries", () => {
    expect(absentFrom(REPO)).toStrictEqual([]);
    const named = Object.values(SEATS).flatMap((entry) => [
      ...entry.owners,
      ...entry.tests.map(({ file }) => file),
    ]);
    expect(new Set(absentFrom(tree({})))).toStrictEqual(new Set(named));
    const [first = { file: "", name: "" }] = SEATS.solver.tests;
    const renamed = tree({ [first.file]: `it("${first.name} once reworded", () => {});\n` });
    expect(absentFrom(renamed).some((line) => line.startsWith(`${first.file}: `))).toBe(true);
  });
});
