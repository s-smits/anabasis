import { campaignName } from "#skills/main/logs.ts";
import { printed } from "#skills/main/print.ts";
import { readingLines } from "#skills/comparison-reading/scripts/reading.ts";
import { starterLines } from "#skills/comparison-reading/scripts/starter-reads.ts";
import { lastHost } from "#src/kernel/condition.ts";
import { type LogEvent, TRACE_KINDS } from "#src/kernel/log.ts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, mainTree } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { pooled } from "#src/meta/pool.ts";
import { capturedExecPath, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { degradationLines } from "#tools/runs/alerts.ts";
import { hostOf } from "#tools/runs/manage.ts";
import { receipts } from "#tools/runs/receipt.ts";
import { atCommit, CLI, logEvents, readNamed } from "#tools/runs/registry.ts";
import { callRows, climbText, epochSpendLines, executionRows, transferRows } from "./climb.ts";
import { draftAuditRows, groundingRows, seatSummaryRows, wallAuditRows } from "./components.ts";
import { draftRows } from "./drafted.ts";
import { indexOf } from "./folds.ts";
import { WRI } from "./index.ts";
import { gamingRows, nameRows, portabilityRows } from "./names.ts";
import { pairRows, scoreRows } from "./pairs.ts";
import { overview, rendered } from "./read.ts";
import { checkRows, deliverableRows, programOnDisk, rejectionRows } from "./rejections.ts";
import { continuityRows } from "./signals.ts";
import { aimRows, nearnessRows, practiceRows, tasksLines } from "./tasks.ts";

interface Parsed {
  readonly log: string;
  readonly repo: string;
  readonly events: readonly LogEvent[];
  readonly quiet: readonly LogEvent[];
  readonly size: number;
}

interface Source {
  readonly log: string;
  readonly repo: string;
  readonly parsed: () => Parsed;
}

interface About {
  readonly name: string;
  readonly answers: string;
  readonly named?: boolean;
  readonly embeds?: boolean;
}

type Reader =
  | (About & { readonly read: (parsed: Parsed) => readonly string[] })
  | (About & { readonly args: (log: string, repo: string) => readonly string[] });

export interface Derived {
  readonly name: string;
  readonly dir: string;
  readonly ran: boolean;
  readonly failed: readonly string[];
}

const SKILLS = ".claude/skills";
const MANIFEST = "manifest.json";
const WIDTH = 4;
const READER_MS = 180_000;
const ENV_KEYS = [
  "PATH",
  "HOME",
  "ANA_EMBED_HOME",
  "ANA_SEMANTICS_NO_INSTALL",
  "ANA_SEMANTICS_THREADS",
] as const;

const inProc = (name: string, answers: string, read: (p: Parsed) => readonly string[]): Reader => ({
  name,
  answers,
  read,
});

function hostLine(log: string, events: readonly LogEvent[], repo: string): string {
  const last = lastHost(events);
  const here = hostOf(repo) ?? "";
  const launch = receipts(log).at(-1);
  const commit =
    launch === undefined
      ? "; no launch receipt beside the log"
      : `; the last launch's receipt names commit ${launch.commit.slice(0, 8)}${launch.dirty ? ", from a dirty tree" : ""}`;
  const said = (line: string) =>
    `host-code digest (of src, vendor and package.json, not a commit): ${line}${commit}`;
  if (last === undefined) {
    return said(`no condition in the log; this checkout's is ${here.slice(0, 8)}`);
  }
  if (last === here) {
    return said(`the last condition's and this checkout's are both ${here.slice(0, 8)}`);
  }
  const trees = [
    resolve(dirname(log), "..", "..", ".."),
    ...(launch === undefined ? [] : [atCommit(repo, launch.commit)]),
  ];
  const tree = trees.find((each) => hostOf(each) === last);
  return tree === undefined
    ? said(
        `the last condition's is ${last.slice(0, 8)} and this checkout's is ${here.slice(0, 8)}, so every statement about source is about another tree`,
      )
    : said(
        `the last condition's is ${last.slice(0, 8)}, which \`${tree}\` holds as it stands, so read source there; this checkout's is ${here.slice(0, 8)}`,
      );
}

export const overviewText = (log: string, events: readonly LogEvent[], repo: string): string =>
  `${rendered(overview(events, receipts(log)))}\n\n${hostLine(log, events, repo)}\n`;

export const READERS: readonly Reader[] = [
  inProc("rows", "rows A to F and every trigger with its detail (`wri.ts read`)", ({ log, events, repo }) => [
    overviewText(log, events, repo),
  ]),
  inProc(
    "readings",
    "each comparison's tally, p, wins to spare or losses short, cap, A/A, zone and gap to the best",
    ({ events }) => readingLines(events),
  ),
  inProc(
    "scores",
    "each comparison recounted by task: validity vs objective, A/A halves, answer/objective repetition, practised-family split, and step removals",
    ({ events }) => scoreRows(events),
  ),
  inProc(
    "starter-reads",
    "each starter comparison after a promotion, its tally split by where each task came from",
    ({ events }) => starterLines(events),
  ),
  inProc(
    "transfer",
    "2x2 starter-read matrix (task origin x practised family before promotion), post-promotion batches, and Builder practice/band discipline",
    ({ events }) => transferRows(events),
  ),
  inProc(
    "degradations",
    "each session or solve a model other than the one asked for served",
    ({ log, events }) => [`${campaignName(log)}: ${degradationLines(events).join("\n")}`],
  ),
  inProc(
    "climb",
    "promotions, whether each was confirmed, and the comparisons between them",
    ({ log, events }) => [climbText([{ name: campaignName(log), events }])],
  ),
  {
    name: "source",
    answers: "each launch's commit, whether clean, load, Python, and the flags that differ between launches",
    named: true,
    args: (log) => [CLI, "source", campaignName(log)],
  },
  {
    name: "replay",
    answers: "each reading again under this tree's promotion rule, with and without the bill",
    args: (log, repo) => [
      `${SKILLS}/promotion-tuner/scripts/replay.ts`,
      "--tree",
      repo,
      "--logs",
      dirname(dirname(log)),
      "--name",
      campaignName(log),
    ],
  },
  inProc(
    "tasks",
    "every scored task as its author wrote it and the comparisons that scored it, no outcome",
    ({ events }) => tasksLines(events),
  ),
  inProc(
    "deliverables",
    "deliverable file-artifact capture per comparison arm and role, draft file references, cap hits, and file:* Referee probes",
    ({ quiet }) => deliverableRows(quiet),
  ),
  inProc(
    "checks",
    "one row a check (instrument, rules, controls, refusals, standings), scored pass rate, and human pass-soundness calibration",
    ({ log, quiet }) => checkRows(quiet, programOnDisk(log)),
  ),
  inProc(
    "rejections",
    "one row a rejected solve: the refusing checks, the ruling and its probes, a label, what stands",
    ({ quiet }) => rejectionRows(quiet),
  ),
  inProc(
    "pairs",
    "a row a task a comparison: solves, diff, A/A, ratio to best, tie kind; tallies by writer and family",
    ({ quiet }) => pairRows(quiet),
  ),
  inProc(
    "execution",
    "per comparison side: endings, turns, wall share, tool errors/non-zero exits, compactions, inside-call wait share, pass routes, long calls, queue and load",
    ({ events }) => executionRows(indexOf(events)),
  ),
  inProc(
    "continuity",
    "compactions with read_opening recovery, resting Examiner multi-ask conversations, and interrupted Builder handovers",
    ({ events }) => continuityRows(events),
  ),
  inProc(
    "aim",
    "each Examiner session's reference, friction, family spread, cost per held task, and each side's measures against the author's best",
    ({ events }) => aimRows(events),
  ),
  inProc(
    "drafted",
    "how the exam was drafted: each draft and its faults, the standing draft's counts, admitted checks",
    ({ events }) => draftRows(events),
  ),
  inProc(
    "draft-audit",
    "adversarial draft auditor passes (`referee.draft`), finding kinds, refusals, spend/turns, and unverified final-pass cap leaks",
    ({ events }) => draftAuditRows(events),
  ),
  inProc(
    "grounding",
    "verifier tool provenance (`host-tools.json`, staged `.toolchain/bin/`, author vs admitted checks) and `faulty`/verifier non-result counts",
    ({ log, events }) => groundingRows(events, join(dirname(log), "exams")),
  ),
  inProc(
    "wall-audit",
    "runtime cross-seat wall boundary signals in Builder/Examiner traces and cross-arm `solve.finished.network` parity",
    ({ events }) => wallAuditRows(events),
  ),
  inProc(
    "seats",
    "unified per-role agentic component ledger (runs, turns, calls, errors, anomalies, spend share) and post-pause comparison overshoots",
    ({ events }) => seatSummaryRows(events),
  ),
  inProc(
    "gaming",
    "cross-component reward-hacking and specification-gaming leads across draft, referee.draft, examiner, builder, solver, and referee",
    ({ events }) => gamingRows(events),
  ),
  inProc(
    "practice",
    "one row a practice solve: its harness's role, its ending and what the state moved",
    ({ events }) => practiceRows(events),
  ),
  inProc(
    "calls",
    "per harness, side and program: calling solves, calls, errors and non-zero exits",
    ({ events }) => callRows(events),
  ),
  inProc(
    "epoch-spend",
    "each epoch's billed dollars by role, active vs wall hours, billing residual, unpriced compactions, and $/promotion",
    ({ events }) => epochSpendLines(events),
  ),
  inProc("nearness", "word 3-gram Jaccard overlap between each task and earlier ones", ({ events }) =>
    nearnessRows(events),
  ),
  {
    name: "semantics",
    embeds: true,
    answers:
      "quantised CLS semantic clustering over tasks (centred novelty and cross-family clones), Auditor rulings (split and restated defects), and solver tool error modes by harness",
    args: (log) => ["tools/wri/semantics.ts", log],
  },
  inProc(
    "names",
    "where a kept harness's own files name a task or copy six words of its public input",
    ({ log, events }) => nameRows(events, join(dirname(log), "states")),
  ),
  inProc(
    "portability",
    "static export-readiness audit of each kept harness: host paths, shebangs, bin modes, broken links, exam-key coupling, and guide/tool weight",
    ({ log, events }) => portabilityRows(events, join(dirname(log), "states")),
  ),
  {
    name: "versions",
    answers: "each kept harness, its parent, and what moved between them",
    args: (log) => [`${SKILLS}/design-and-seats/scripts/harness-versions.ts`, log],
  },
  {
    name: "history",
    answers:
      "same-domain version-over-version backtracking weighted by release gap (direct/near runs with stored syntheses & outside reads, mid cohort rollups, distant background)",
    args: (log) => [WRI, "backtrack", "--log", log],
  },
];

export function sourceOf(log: string, repo: string): Source {
  let once: Parsed | undefined;
  return {
    log,
    repo,
    parsed: () =>
      (once ??= (() => {
        const { size } = Bun.file(log);
        const events = logEvents(log);
        return { log, repo, events, quiet: events.filter(({ kind }) => !TRACE_KINDS.has(kind)), size };
      })()),
  };
}

export const readersFor = (noEmbed: boolean): readonly Reader[] =>
  noEmbed ? READERS.filter((reader) => reader.embeds !== true) : READERS;

export async function readerOutput(
  reader: Reader,
  source: Source,
  timeout = READER_MS,
): Promise<{ text: string; ok: boolean; cut: boolean; size: number }> {
  if (reader.named === true) {
    const name = campaignName(source.log);
    let found: string | null = null;
    try {
      found = readNamed(name, source.repo).path;
    } catch {
      // missing or duplicate name leaves `found` null
    }
    if (found !== source.log) {
      return {
        text: `not read: ${reader.name} finds a campaign by its name, and ${name} names ${found ?? "no one campaign here"}, not ${source.log}\n`,
        ok: true,
        cut: false,
        size: Bun.file(source.log).size,
      };
    }
  }
  if ("args" in reader) {
    const env: Record<string, string> = { ANA_HOP: "1" };
    for (const key of ENV_KEYS) {
      Object.assign(env, keyIfDefined(key, runtimeProcess.env[key]));
    }
    const size = Bun.file(source.log).size;
    const ran = await runCaptured([capturedExecPath, ...reader.args(source.log, source.repo)], {
      cwd: source.repo,
      timeout,
      env,
    });
    const ok = ran.exitCode === 0;
    const ending = ok
      ? ""
      : `\n-- ${reader.name} ended ${ran.signal ?? `with exit ${String(ran.exitCode)}`}\n`;
    const stderr = ran.stderr.trim() === "" ? "" : `\n-- stderr\n${ran.stderr}`;
    return { text: `${ran.stdout}${ending}${stderr}`, ok, cut: ran.signal !== null, size };
  }
  try {
    const parsed = source.parsed();
    return { text: `${reader.read(parsed).join("\n")}\n`, ok: true, cut: false, size: parsed.size };
  } catch (error) {
    const stack = error instanceof Error ? `${error.stack ?? ""}\n` : "";
    return {
      text: `${stack}-- ${reader.name} failed: ${errorMessage(error)}\n`,
      ok: false,
      cut: false,
      size: Bun.file(source.log).size,
    };
  }
}

export const derivedOf = (repo: string) => join(mainTree(repo), "data", "derived");
export const folderOf = (root: string, log: string) =>
  join(root, `${campaignName(log)}@${hashJsonValue(log).slice(0, 12)}`);

function kept(dir: string): { stamp: string; failed: string[] } | null {
  const file = join(dir, MANIFEST);
  if (!existsSync(file)) {
    return null;
  }
  const manifest = asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  return isString(manifest?.stamp)
    ? {
        stamp: manifest.stamp,
        failed: Array.isArray(manifest.failed) ? manifest.failed.filter(isString) : [],
      }
    : null;
}

export async function derive(
  log: string,
  {
    root,
    repo,
    force = false,
    readers = READERS,
  }: { root: string; repo: string; force?: boolean; readers?: readonly Reader[] },
): Promise<Derived> {
  const name = campaignName(log);
  const dir = folderOf(root, log);
  const { size, lastModified } = Bun.file(log);
  const stamp = JSON.stringify([
    log,
    size,
    lastModified,
    gitMaybe(repo, "rev-parse", "HEAD")?.trim() ?? null,
    readers.map((reader) => reader.name),
  ]);
  const before = kept(dir);
  if (!force && before?.stamp === stamp) {
    return { name, dir, ran: false, failed: before.failed };
  }
  const work = join(root, `.${basename(dir)}.${String(runtimeProcess.pid)}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const source = sourceOf(log, repo);
  const ended = new Set<string>();
  const write = async (reader: Reader) => {
    const { text, ok } = await readerOutput(reader, source);
    writeFileSync(join(work, `${reader.name}.txt`), text);
    if (!ok) {
      ended.add(reader.name);
    }
  };
  await Promise.all([
    pooled(
      readers.filter((each) => "args" in each),
      WIDTH,
      write,
    ),
    (async () => {
      for (const reader of readers.filter((each) => !("args" in each))) {
        await Bun.sleep(0);
        await write(reader);
      }
    })(),
  ]);
  const failed = readers.map((reader) => reader.name).filter((reader) => ended.has(reader));
  writeFileSync(
    join(work, MANIFEST),
    `${JSON.stringify({ stamp, failed, at: new Date().toISOString() }, null, 2)}\n`,
  );
  const old = `${work}.old`;
  if (existsSync(dir)) {
    renameSync(dir, old);
  }
  renameSync(work, dir);
  rmSync(old, { recursive: true, force: true });
  return { name, dir, ran: true, failed };
}

function linesOf(file: string): string {
  if (!existsSync(file)) {
    return "none";
  }
  const text = readFileSync(file, "utf8").trimEnd();
  return text === "" ? "0" : String(text.split("\n").length);
}

export function derivedMap(
  folders: readonly { readonly name: string; readonly dir: string }[],
  readers: readonly Reader[] = READERS,
): string {
  const held = folders.filter(({ dir }) => existsSync(dir));
  if (held.length === 0) {
    return "";
  }
  const where = held.map(({ name, dir }) => `\`${name}\` in \`${dir}/\``).join(", ");
  return [
    `Each campaign's folder (${where}) holds one file a reader. The last column is the file's lines${held.length === 1 ? "" : ", a campaign in that order"}.`,
    "",
    printed(
      ["file", "holds", "lines"],
      readers.map(({ name, answers }) => [
        `\`${name}.txt\``,
        answers,
        held.map(({ dir }) => linesOf(join(dir, `${name}.txt`))).join(" / "),
      ]),
    ),
  ].join("\n");
}

export function derivedLine(done: readonly Derived[], root: string): string {
  const ran = done.filter((each) => each.ran).length;
  const failed = done.flatMap(({ name, failed: readers }) => readers.map((reader) => `${name}/${reader}`));
  const faults = failed.length === 0 ? "" : `; readers that failed: ${failed.join(", ")}`;
  return `derived ${String(ran)} of ${String(done.length)} campaigns into ${root}, ${String(done.length - ran)} unchanged${faults}`;
}

export function derivedText(done: readonly Derived[], readers: readonly Reader[] = READERS): string {
  return done
    .flatMap(({ name, dir }) =>
      readers.map(({ name: reader }) => {
        const file = join(dir, `${reader}.txt`);
        return `## ${name} · ${reader}\n\n${existsSync(file) ? readFileSync(file, "utf8").trim() : "(not derived)"}\n`;
      }),
    )
    .join("\n");
}
