#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { keyIfDefined, keysIf } from "#src/meta/optional-key.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join, relative, resolve } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import {
  checkHost,
  checkPlaces,
  fleetPlaces,
  namedPlaces,
  NO_VERDICT,
  placeEnv,
  spread,
} from "#tools/runs/host-config.ts";
import type { Place } from "#tools/runs/host-config.ts";
import { within } from "#tools/runtime/gate.ts";
import { PER_TEST_WALL_MS } from "#tools/runtime/test-suite.ts";
import * as ts from "typescript5";
import { cleanLocalTestEnv, survivorClusters } from "./shared.ts";

interface Mutant {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}
interface Result {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly killed: Record<string, boolean | null>;
}
export interface Job {
  readonly file: string;
  readonly out: string;
  readonly suites: Readonly<Record<string, readonly string[]>>;
  readonly ids?: ReadonlySet<string>;
}
export interface Settings {
  readonly fleet: boolean;
  readonly jobs: number | undefined;
  readonly local: number | undefined;
  readonly stopAtKill: boolean;
  readonly seconds: number;
  readonly deadline: number;
  readonly clones: string;
  readonly exclude?: ReadonlySet<string>;
}
interface Worker {
  readonly place: Place;
  readonly clone: string;
  readonly away: boolean;
}

const SWAPS = new Map(
  Object.entries({
    "<": "<=",
    "<=": "<",
    ">": ">=",
    ">=": ">",
    "===": "!==",
    "!==": "===",
    "&&": "||",
    "||": "&&",
    "+": "-",
    "-": "+",
    "??": "&&",
  }),
);
const VERDICT = /\n *\d+ (?<kind>pass|fail)|\nBailed out after \d+ failures?/u;
const SPAWNS =
  /\b(?:Bun\.spawn|Bun\.spawnSync|spawnSync|spawnTextSync|execTextSync|execFileSync|capturedSpawn|runSync|runCaptured|runTextSync|capturedExecPath|child_process)\b/u;
export const LEDGER = ".claude/skills/test-code-alignment/answered-survivors.tsv";
const ANSWERED_SHARE = 0.1;
const GIT_CLONE_COMMIT = [
  "-c",
  "user.email=mutate@local",
  "-c",
  "user.name=mutate",
  "-c",
  "commit.gpgsign=false",
  "commit",
  "--no-verify",
  "-q",
  "-m",
  "clone",
];
const chunkOf = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const inert = (node: ts.Node) =>
  ts.isTypeNode(node) ||
  ts.isImportDeclaration(node) ||
  ts.isTemplateExpression(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  (ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "console");

function edits(node: ts.Node, tree: ts.SourceFile): [number, number, string, string][] {
  const at = (one: ts.Node) => one.getStart(tree);
  const text = (one: ts.Node) => one.getText(tree);
  if (ts.isBinaryExpression(node)) {
    const op = text(node.operatorToken);
    const to = SWAPS.get(op);
    return to === undefined
      ? []
      : [[at(node.operatorToken), node.operatorToken.getEnd(), to, `${op} -> ${to}`]];
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return [[at(node), at(node.operand), "", "drop !"]];
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    const to = String(node.kind !== ts.SyntaxKind.TrueKeyword);
    return [[at(node), node.getEnd(), to, `${text(node)} -> ${to}`]];
  }
  if (ts.isNumericLiteral(node) && Number.isFinite(Number(node.text.replaceAll("_", "")))) {
    const to = String(Number(node.text.replaceAll("_", "")) + 1);
    return [[at(node), node.getEnd(), `(${to})`, `${node.text} -> ${to}`]];
  }
  if (ts.isIfStatement(node)) return [[at(node), node.getEnd(), ";", "delete if"]];
  if (ts.isConditionalExpression(node)) {
    return [
      [
        at(node),
        node.getEnd(),
        `(${text(node.condition)}) ? (${text(node.whenFalse)}) : (${text(node.whenTrue)})`,
        "swap ?:",
      ],
    ];
  }
  const rows = ts.isArrayLiteralExpression(node) ? node.elements : [];
  const row = (one: ts.Expression) =>
    ts.isObjectLiteralExpression(one) && one.properties.some((each) => each.name?.getText(tree) === "code");
  if (rows.length < 3 || !rows.every(row)) return [];
  return rows.flatMap((one, i): [number, number, string, string][] => {
    const next = rows[i + 1];
    const deleted: [number, number, string, string] = [
      at(one),
      one.getEnd(),
      '{ code: "deleted", move: () => null }',
      `delete row ${String(i)}`,
    ];
    return next === undefined
      ? [deleted]
      : [
          deleted,
          [at(one), next.getEnd(), `${text(next)}, ${text(one)}`, `swap rows ${String(i)},${String(i + 1)}`],
        ];
  });
}

export function mutantsOf(root: string, file: string): Mutant[] {
  const tree = ts.createSourceFile(
    file,
    readFileSync(join(root, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const found: Mutant[] = [];
  const visit = (node: ts.Node): void => {
    if (inert(node)) return;
    for (const [start, end, text, label] of edits(node, tree)) {
      const line = tree.getLineAndCharacterOfPosition(start).line + 1;
      found.push({ id: `${file}:${String(start)}:${label}`, file, line, label, start, end, text });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

const linesOf = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
export const resultsOf = (path: string): Result[] => linesOf(path).map((line) => parseJsonAs<Result>(line));

export function verdictOf({ killed }: Result): "killed" | "survived" | "unread" {
  const verdicts = Object.values(killed);
  if (verdicts.includes(true)) return "killed";
  return verdicts.length > 0 && verdicts.every((one) => one === false) ? "survived" : "unread";
}

export function answeredBy(ledger: string, sourceOf: (file: string, line: number) => string) {
  const rows = new Set(ledger.split("\n").map((row) => row.split("\t").slice(0, 3).join("\t")));
  return ({ file, line, label }: Result): boolean =>
    [label, "*"].some((each) => rows.has([file, each, sourceOf(file, line).trim()].join("\t")));
}

function cloneTree(root: string, clone: string, standalone: boolean): void {
  rmSync(clone, { recursive: true, force: true });
  mkdirSync(clone, { recursive: true });
  const listed = gitMaybe(
    root,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  );
  const ignored = new Set(["node_modules", "node_modules/", ...(listed ?? "").split("\0")]);
  const gitDir = gitMaybe(root, "rev-parse", "--absolute-git-dir");
  for (const name of readdirSync(root)) {
    if (name === ".git") {
      if (!standalone && gitDir !== null) writeFileSync(join(clone, name), `gitdir: ${gitDir}\n`);
    } else if (!ignored.has(name) && !ignored.has(`${name}/`)) {
      cpSync(join(root, name), join(clone, name), { recursive: true, verbatimSymlinks: true });
    }
  }
  if (standalone && gitDir !== null) {
    gitMaybe(clone, "init", "-q");
    gitMaybe(clone, "add", "-A");
    gitMaybe(clone, ...GIT_CLONE_COMMIT);
  }
}

function workersFor(root: string, settings: Settings): { places: Place[]; workers: Worker[] } {
  const excluded = settings.exclude ?? new Set<string>();
  const explicitHost = checkHost()?.trim() ?? "";
  const named = !settings.fleet && !["", "here"].includes(explicitHost);
  if (named && excluded.has(explicitHost)) {
    throw new Error(`--exclude excludes the selected host ${explicitHost}`);
  }
  let listed: readonly Place[];
  try {
    listed = (settings.fleet ? fleetPlaces : checkPlaces)(root, settings.jobs).filter(
      ({ remote }) => remote === undefined || !excluded.has(remote),
    );
  } catch (error) {
    throw new Error(
      `${errorMessage(error)}; ANA_CHECK_HOST=here without --fleet runs every suite on this machine`,
      { cause: error },
    );
  }
  const routed = (place: Place) => place.remote !== undefined || named;
  const remotePlaces = listed.filter(routed);
  const localSlots = settings.local;
  const here: readonly Place[] =
    localSlots === undefined
      ? remotePlaces.length === 0
        ? listed
        : []
      : localSlots > 0
        ? [{ slots: localSlots }]
        : [];
  const places = [...here, ...remotePlaces];
  if (places.length === 0) throw new Error("no check places remain after --exclude / --local");
  if (places.some(({ remote }) => remote !== undefined)) {
    console.error(`mutants run on ${namedPlaces(places)} at once`);
  }
  const workers = places
    .flatMap((place) => Array.from({ length: place.slots }, () => place))
    .map((place, index) => {
      const away = !here.includes(place) && routed(place);
      const clone = `${settings.clones}.clone-${String(index)}`;
      cloneTree(root, clone, !away);
      const modules = resolve(root, "node_modules");
      if (!away && existsSync(modules)) symlinkSync(modules, join(clone, "node_modules"));
      return { place, clone, away };
    });
  return { places, workers };
}

const BATCH_SIZE = 8;
const PROBE_LIMIT = 3;

const exact = (path: string) => (/^\.{0,2}\//u.test(path) ? path : `./${path}`);

interface Verdict {
  readonly said: boolean | null | "elsewhere";
  readonly stderr: string;
}
interface RunnableSuite {
  readonly name: string;
  readonly paths: readonly string[];
  readonly ms: number;
}
interface SuiteRun {
  readonly worker: Worker;
  readonly file: string;
  readonly killed: Record<string, boolean | null>;
  readonly yields: Map<string, { readonly runs: number; readonly kills: number }>;
  readonly settings: Settings;
}

async function verdict(
  worker: Worker,
  paths: readonly string[],
  seconds: number,
  flags: readonly string[] = [],
): Promise<Verdict> {
  const argv = [
    "bun",
    "test",
    "--bail",
    "--max-concurrency=4",
    `--timeout=${String(PER_TEST_WALL_MS)}`,
    ...flags,
    ...paths.map(exact),
  ];
  const runTmp = worker.away ? null : mkdtempSync(join(tmpdir(), "ana-mutate-tmp-"));
  try {
    const ran = await runCaptured(argv, {
      cwd: worker.clone,
      env: worker.away
        ? { ...Bun.env, ...placeEnv(worker.place), ANA_RUNNER_WALL: String(seconds) }
        : cleanLocalTestEnv(runTmp ?? tmpdir()),
      ...keysIf(!worker.away, () => ({ timeout: seconds * 1000 })),
    });
    const output = ran.stdout + ran.stderr;
    if (worker.away && NO_VERDICT.has(ran.exitCode ?? 0)) return { said: "elsewhere", stderr: ran.stderr };
    if (ran.exitCode === null) return { said: null, stderr: ran.stderr };
    return { said: VERDICT.test(output) ? ran.exitCode !== 0 : null, stderr: ran.stderr };
  } finally {
    if (runTmp !== null) rmSync(runTmp, { recursive: true, force: true });
  }
}

const pathBoundary = (line: string, clean: string): boolean => {
  const at = line.indexOf(`${clean}:`);
  return at === 0 || (at > 0 && ["/", "(", " "].includes(line[at - 1] ?? ""));
};

function failingSuite(chunk: readonly RunnableSuite[], stderr: string): RunnableSuite | null {
  const lines = stderr.split("\n");
  const byHeader = new Map<string, RunnableSuite>();
  for (const suite of chunk) {
    for (const path of suite.paths) byHeader.set(`${path.replace(/^\.\//u, "")}:`, suite);
  }
  let active: RunnableSuite | null = null;
  let failedAt = -1;
  for (const [i, raw] of lines.entries()) {
    const trimmed = raw.trim();
    const header = byHeader.get(trimmed);
    if (header !== undefined) active = header;
    if (/^(?:\(fail\) |\(error\) |error:|# Unhandled error)/u.test(trimmed)) {
      failedAt = i;
      break;
    }
  }
  if (failedAt !== -1) {
    for (const raw of lines.slice(failedAt + 1)) {
      const hit = chunk.find((s) => s.paths.some((p) => pathBoundary(raw, p.replace(/^\.\//u, ""))));
      if (hit !== undefined) return hit;
    }
  }
  return active;
}

const spawns = (root: string, paths: readonly string[]) =>
  paths
    .flatMap((path) => [
      path,
      ...[...within(root, path, Number.POSITIVE_INFINITY)].filter((f) => f.startsWith("test/")),
    ])
    .some((file) => existsSync(join(root, file)) && SPAWNS.test(readFileSync(join(root, file), "utf8")));

function idleLines(root: string, lcov: string): Map<string, Set<number>> {
  const realRoot = realpathSync(root);
  const idle = new Map<string, Set<number>>();
  let lines: Set<number> | undefined;
  for (const rawRow of lcov.split("\n")) {
    const row = rawRow.replace(/\r$/u, "");
    if (row.startsWith("SF:")) {
      const abs = resolve(root, row.slice(3).trim());
      const norm = relative(realRoot, existsSync(abs) ? realpathSync(abs) : abs).replaceAll("\\", "/");
      idle.set(norm, (lines = idle.get(norm) ?? new Set()));
    } else if (row.startsWith("DA:") && row.endsWith(",0")) {
      lines?.add(Number(row.slice(3, row.indexOf(","))));
    }
  }
  return idle;
}

async function baseline(
  seats: readonly Worker[],
  suites: ReadonlyMap<string, readonly string[]>,
  seconds: number,
  coverage: Map<string, ReadonlyMap<string, ReadonlySet<number>>>,
) {
  type Entry = readonly [string, readonly string[]];
  const [away, clone] = [seats[0]?.away === true, seats[0]?.clone ?? ""];
  const [batchable, singles]: [Entry[], Entry[]] = [[], []];
  for (const entry of suites) {
    const canBatch =
      suites.size > 20 || (suites.size > 4 && (away || coverage.has(entry[0]) || spawns(clone, entry[1])));
    (canBatch ? batchable : singles).push(entry);
  }
  const chunkCount = Math.ceil(batchable.length / BATCH_SIZE);
  const chunks: Entry[][] = Array.from({ length: chunkCount }, () => []);
  for (const [i, entry] of batchable.entries()) chunks[i % chunkCount]?.push(entry);
  const times = new Map<string, number | null>();
  const failed: string[] = [];
  let unavailable: string | null = null;
  const noteUnavailable = (seat: Worker, name: string) => {
    chunks.length = 0;
    singles.length = 0;
    const at = seat.place.remote === undefined ? "" : ` on ${seat.place.remote}`;
    unavailable = `baseline suite "${name}" did not pass unmutated (no verdict)${at}`;
  };
  await Promise.all(
    seats.map(async (seat) => {
      for (let chunk = chunks.shift(); chunk !== undefined; chunk = chunks.shift()) {
        if (unavailable !== null) return;
        const began = Date.now();
        const { said } = await verdict(
          seat,
          chunk.flatMap(([, paths]) => paths),
          seconds,
        );
        if (said === "elsewhere") return noteUnavailable(seat, chunk[0]?.[0] ?? "");
        if (said === false) {
          const each = Math.max(1, Math.round((Date.now() - began) / chunk.length));
          for (const [name] of chunk) times.set(name, each);
        } else if (unavailable === null) singles.push(...chunk);
      }
    }),
  );
  if (unavailable !== null) return { times, failed, unavailable };
  await Promise.all(
    seats.map(async (seat) => {
      for (let next = singles.shift(); next !== undefined; next = singles.shift()) {
        if (unavailable !== null) return;
        const [name, paths] = next;
        const covered = !seat.away && !coverage.has(name) && !spawns(seat.clone, paths);
        const dir = `${seat.clone}.coverage`;
        const flags = covered ? ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`] : [];
        const attempt = async () => {
          rmSync(dir, { recursive: true, force: true });
          const began = Date.now();
          const { said } = await verdict(seat, paths, seconds, flags);
          return { said, elapsed: Date.now() - began };
        };
        let tried = await attempt();
        if (tried.said !== false && tried.said !== "elsewhere" && suites.size > 1 && unavailable === null) {
          tried = await attempt();
        }
        if (tried.said === "elsewhere") return noteUnavailable(seat, name);
        times.set(name, tried.said === false ? tried.elapsed : null);
        if (tried.said === false && covered && existsSync(join(dir, "lcov.info"))) {
          coverage.set(name, idleLines(seat.clone, readFileSync(join(dir, "lcov.info"), "utf8")));
        }
        if (tried.said === false) continue;
        const at = seat.place.remote === undefined ? "" : ` on ${seat.place.remote}`;
        failed.push(
          `baseline suite "${name}" did not pass unmutated (${tried.said === true ? "failed" : "no verdict"})${at}`,
        );
      }
    }),
  );
  return { times, failed, unavailable };
}

async function runSuiteList(
  run: SuiteRun,
  runnable: readonly RunnableSuite[],
  probeCount: number,
): Promise<"done" | "elsewhere"> {
  const { worker, file, killed, yields, settings } = run;
  const bump = (name: string, hit: boolean) => {
    const prev = yields.get(`${file}\0${name}`) ?? { runs: 0, kills: 0 };
    yields.set(`${file}\0${name}`, { runs: prev.runs + 1, kills: prev.kills + Number(hit) });
  };
  const runOne = async ({ name, paths, ms }: RunnableSuite) => {
    const { said } = await verdict(worker, paths, Math.min(settings.seconds, 30 + Math.ceil(ms / 100)));
    if (said === "elsewhere") return "elsewhere" as const;
    killed[name] = said;
    if (said !== null) bump(name, said);
    return said === true && settings.stopAtKill ? ("killed" as const) : ("next" as const);
  };
  const runEach = async (list: readonly RunnableSuite[]) => {
    for (const suite of list) {
      const step = await runOne(suite);
      if (step !== "next") return step;
    }
    return "next" as const;
  };
  const lead = await runEach(settings.stopAtKill ? runnable.slice(0, probeCount) : runnable);
  if (lead === "elsewhere") return "elsewhere";
  if (lead === "killed" || !settings.stopAtKill) return "done";
  for (const chunk of chunkOf(
    runnable.slice(probeCount).toSorted((a, b) => a.ms - b.ms),
    BATCH_SIZE,
  )) {
    const budget = Math.min(
      settings.seconds,
      Math.max(60, 30 + Math.ceil(chunk.reduce((sum, s) => sum + s.ms, 0) / 100)),
    );
    const { said, stderr } =
      chunk.length === 1
        ? { said: null, stderr: "" }
        : await verdict(
            worker,
            chunk.flatMap((s) => s.paths),
            budget,
          );
    if (said === "elsewhere") return "elsewhere";
    if (said === false) {
      for (const { name } of chunk) {
        killed[name] = false;
        bump(name, false);
      }
    } else if (said === true) {
      const suspect = failingSuite(chunk, stderr);
      if (suspect !== null) {
        const confirm = await runOne(suspect);
        if (confirm === "elsewhere") return "elsewhere";
        if (confirm === "killed") return "done";
      }
      const step = await runEach(chunk.filter((suite) => suite !== suspect));
      if (step !== "next") return step === "elsewhere" ? "elsewhere" : "done";
    } else {
      const step = await runEach(chunk);
      if (step !== "next") return step === "elsewhere" ? "elsewhere" : "done";
    }
  }
  return "done";
}

export async function runMutants(
  root: string,
  jobs: readonly Job[],
  settings: Settings,
): Promise<{ read: number; held: number; unrun: number }> {
  const done = new Map(jobs.map(({ out }) => [out, new Set(resultsOf(out).map(({ id }) => id))]));
  const held = [...done.values()].reduce((sum, ids) => sum + ids.size, 0);
  const tasks = jobs.flatMap((job) => {
    const mutants = mutantsOf(root, job.file);
    const wanted = [...(job.ids ?? [])].filter((id) => id.startsWith(`${job.file}:`));
    const current = new Set(mutants.map(({ id }) => id));
    const stale = wanted.filter((id) => !current.has(id)).length;
    if (stale > 0) {
      console.error(
        `stale --only IDs in ${job.file}: ${String(stale)}/${String(wanted.length)} matched no current mutant (code moved since recorded)`,
      );
    }
    return mutants
      .filter(({ id }) => done.get(job.out)?.has(id) !== true && (job.ids?.has(id) ?? true))
      .map((mutant) => ({ mutant, job }));
  });
  if (tasks.length === 0) return { read: 0, held, unrun: 0 };
  const { places, workers } = workersFor(root, settings);
  const realRoot = realpathSync(root);
  const normFile = (file: string) => {
    const abs = resolve(root, file);
    return relative(realRoot, existsSync(abs) ? realpathSync(abs) : abs).replaceAll("\\", "/");
  };
  const originals = new Map(jobs.map(({ file }) => [file, readFileSync(join(root, file), "utf8")]));
  const suites = new Map(jobs.flatMap((job) => Object.entries(job.suites)));
  const took = new Map<Place, ReadonlyMap<string, number | null>>();
  const coverage = new Map<string, ReadonlyMap<string, ReadonlySet<number>>>();
  const yields = new Map<string, { readonly runs: number; readonly kills: number }>();
  let read = 0;
  const { unrun, refused } = await spread(places, tasks, {
    qualify: async ({ place }) => {
      const seats = workers.filter((w) => w.place === place);
      const { times, failed, unavailable } = await baseline(seats, suites, settings.seconds, coverage);
      took.set(place, times);
      if (unavailable !== null) return unavailable;
      if (failed.length === suites.size) return failed[0] ?? null;
      for (const why of failed) console.error(`${why}; ${place.remote ?? "here"} skips it`);
      return null;
    },
    halt: () => Date.now() >= settings.deadline,
    run: async ({ mutant, job }, { place, index }) => {
      const worker = workers[index];
      if (worker === undefined) throw new Error(`no copy for seat ${String(index)}`);
      const [path, original] = [join(worker.clone, mutant.file), originals.get(mutant.file) ?? ""];
      writeFileSync(path, original.slice(0, mutant.start) + mutant.text + original.slice(mutant.end));
      const killed: Record<string, boolean | null> = Object.fromEntries(
        Object.keys(job.suites).map((n) => [n, null]),
      );
      const yieldOf = (n: string) => yields.get(`${mutant.file}\0${n}`) ?? { runs: 0, kills: 0 };
      const odds = (n: string) => {
        const { runs, kills } = yieldOf(n);
        return (kills + 0.1) / ((runs + 1) * Math.max(50, took.get(place)?.get(n) ?? 0));
      };
      const rank = (n: string) => (yieldOf(n).kills > 0 ? 0 : yieldOf(n).runs === 0 ? 1 : 2);
      const order = Object.entries(job.suites).toSorted(([a], [b]) =>
        settings.stopAtKill ? rank(a) - rank(b) || (rank(a) === 0 ? odds(b) - odds(a) : 0) : 0,
      );
      const norm = normFile(mutant.file);
      const runnable: RunnableSuite[] = [];
      for (const [name, paths] of order) {
        const ms = took.get(place)?.get(name) ?? null;
        if (ms === null) continue;
        if (coverage.get(name)?.get(norm)?.has(mutant.line) === true) killed[name] = false;
        else runnable.push({ name, paths, ms });
      }
      const killers = runnable.filter(({ name }) => rank(name) === 0).length;
      const probeCount = Math.min(runnable.length, Math.max(PROBE_LIMIT, killers));
      try {
        const status = await runSuiteList(
          { worker, file: mutant.file, killed, yields, settings },
          runnable,
          probeCount,
        );
        if (status === "elsewhere") {
          console.error(`${place.remote ?? "here"} gave no verdict, so takes no more mutants`);
          return "elsewhere";
        }
      } finally {
        writeFileSync(path, original);
      }
      const { id, file, line, label } = mutant;
      appendFileSync(job.out, `${JSON.stringify({ id, file, line, label, killed })}\n`);
      read += 1;
      return "done";
    },
  });
  if (refused.length === places.length) throw new Error(refused.join("\n"));
  for (const why of refused) console.error(`${why}; it takes no mutants`);
  return { read, held, unrun: unrun.length };
}

function report(args: CommandArgs, results: readonly string[]): number {
  const [old, rows, sources, ids] = [
    args.value("old"),
    results.flatMap(resultsOf),
    new Map<string, string[]>(),
    new Map<string, Set<string>>(),
  ];
  const sourceOf = (file: string) => {
    if (!sources.has(file)) sources.set(file, existsSync(file) ? readFileSync(file, "utf8").split("\n") : []);
    return sources.get(file) ?? [];
  };
  const ledger = linesOf(LEDGER);
  const answered = answeredBy(ledger.join("\n"), (file, line) => sourceOf(file)[line - 1] ?? "");
  const current = ({ file, id }: Result) => {
    if (!ids.has(file)) {
      ids.set(file, new Set(existsSync(file) ? mutantsOf(".", file).map((one) => one.id) : []));
    }
    return ids.get(file)?.has(id) === true;
  };
  const classify =
    old === null
      ? (row: Result) =>
          verdictOf(row) === "killed"
            ? "killed"
            : current(row)
              ? answered(row)
                ? "answered"
                : verdictOf(row)
              : "unread"
      : ({ killed }: Result) => {
          const others = new Set(
            Object.entries(killed).flatMap(([name, kill]) => (name === old ? [] : [kill])),
          );
          const kept = others.has(true);
          if (!kept && (killed[old] === null || killed[old] === undefined || others.has(null)))
            return "unread";
          return `${killed[old] === true ? "O" : "-"}${kept ? "N" : "-"}`;
        };
  const unanswered = rows.filter((row) =>
    [old === null ? "survived" : "O-", "unread"].includes(classify(row)),
  );
  const stale = ledger.slice(1).filter((row) => {
    const [file = "", , source = ""] = row.split("\t");
    return !sourceOf(file).some((line) => line.trim() === source);
  });
  for (const row of stale) {
    console.error(`ledger row matches no line of its file: ${row.split("\t").slice(0, 3).join("  ")}`);
  }
  const before = args.value("before");
  const found = before === null ? 0 : resultsOf(before).filter((row) => verdictOf(row) !== "killed").length;
  const answers = rows.filter((row) => classify(row) === "answered").length;
  const overAnswered = before !== null && answers > found * ANSWERED_SHARE;
  if (overAnswered) {
    console.error(
      `${String(answers)} survivors answered of the ${String(found)} the pass found; fix all but ${String(Math.floor(found * ANSWERED_SHARE))}`,
    );
  }
  const open = Number(unanswered.length + stale.length > 0 || overAnswered);
  if (args.flag("survivors")) {
    for (const row of unanswered) console.log(row.id);
    return open;
  }
  if (args.flag("clusters")) {
    const totals = new Map([...Map.groupBy(rows, (row) => row.file)].map(([f, g]) => [f, g.length] as const));
    const list = survivorClusters(
      ".",
      unanswered.filter((row) => classify(row) !== "unread"),
      totals,
    );
    console.log("file  function  survived  route");
    for (const c of list) {
      console.log(
        `${c.file}  ${c.fn}:${String(c.declLine)}  ${String(c.survived)}  ${c.commitR ? "commit-r" : "widen"}`,
      );
    }
    return open;
  }
  const columns =
    old === null ? ["killed", "answered", "survived", "unread"] : ["ON", "O-", "-N", "--", "unread"];
  console.log(["file", ...columns].join("  "));
  for (const [file, group] of Map.groupBy(rows, (row) => row.file)) {
    console.log(
      [file, ...columns.map((k) => String(group.filter((r) => classify(r) === k).length))].join("  "),
    );
  }
  return open;
}

if (import.meta.main) {
  const usage = [
    "usage: mutate.ts list <worktree> <file>...",
    "       mutate.ts run <worktree> <file>... --out <jsonl> --suites <json> [--fleet] [--exclude <host>]... [--jobs N] [--local N] [--only <ids>] [--stop-at-kill] [--timeout s] [--until <time>] [--clones <prefix>]",
    "       mutate.ts report <jsonl>... [--old <suite>] [--before <jsonl>] [--survivors | --clusters]",
  ].join("\n");
  await runCommand(
    {
      name: "mutate",
      usage,
      options: {
        out: "text",
        suites: "text",
        fleet: "flag",
        exclude: "list",
        jobs: "int",
        local: "int",
        only: "text",
        "stop-at-kill": "flag",
        timeout: "int",
        until: "time",
        clones: "text",
        old: "text",
        survivors: "flag",
        clusters: "flag",
        before: "text",
      },
      positionals: [2, Number.POSITIVE_INFINITY],
    },
    async (args: CommandArgs) => {
      const [sub = "", first = "", ...rest] = args.positionals;
      if (sub === "report") return report(args, [first, ...rest]);
      if (rest.length === 0) return args.die(usage);
      if (sub === "list") {
        for (const file of rest) console.log(`${file}\t${String(mutantsOf(first, file).length)}`);
        return;
      }
      if (sub !== "run") return args.die(usage);
      const out = args.required("out");
      const suites = parseJsonAs<Record<string, string[]>>(readFileSync(args.required("suites"), "utf8"));
      const only = args.value("only");
      const ids = only === null ? undefined : new Set(linesOf(only));
      const deadline = args.time("until") ?? Number.POSITIVE_INFINITY;
      const exclude = new Set(args.list("exclude").flatMap((item) => item.split(",").filter(Boolean)));
      const jobs = args.int("jobs") ?? undefined;
      if (jobs !== undefined && jobs <= 0) args.die(`--jobs must be positive: ${String(jobs)}`);
      const local = args.int("local") ?? undefined;
      if (local !== undefined && local < 0) args.die(`--local must be non-negative: ${String(local)}`);
      const seconds = args.int("timeout") ?? 300;
      if (seconds <= 0) args.die(`--timeout must be positive: ${String(seconds)}`);
      let ran: Awaited<ReturnType<typeof runMutants>>;
      try {
        ran = await runMutants(
          first,
          rest.map((file) => ({ file, out, suites, ...keyIfDefined("ids", ids) })),
          {
            fleet: args.flag("fleet"),
            jobs,
            local,
            stopAtKill: args.flag("stop-at-kill"),
            seconds,
            deadline,
            clones: args.value("clones") ?? out,
            ...keysIf(exclude.size > 0, () => ({ exclude })),
          },
        );
      } catch (error) {
        return args.die(errorMessage(error));
      }
      console.log(`${String(ran.read)} mutants run, ${String(ran.held)} held before`);
      if (ran.unrun > 0) {
        const why =
          Date.now() >= deadline
            ? ` at ${new Date(deadline).toISOString()}`
            : ", since no place gave a verdict";
        args.die(`${String(ran.unrun)} mutants left unrun${why}; run again`);
      }
    },
  );
}
