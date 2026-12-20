import { campaignLabel } from "#skills/main/logs.ts";
import { printed } from "#skills/main/print.ts";
import { epochsOf } from "#src/campaign/climb.ts";
import { lastHost } from "#src/kernel/condition.ts";
import { CALL_KINDS, LOG_FILE, type LogEvent, read, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { capturedExecPath, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { runSync } from "#src/meta/subprocess.ts";
import { plural } from "#src/meta/text.ts";
import { hostOf, snapshotCampaign } from "../runs/manage.ts";
import { receipts, stillRunning } from "../runs/receipt.ts";
import { isCampaign, processes, readable, type Running, treeAt } from "../runs/registry.ts";
import { logAcross } from "../runs/snapshots.ts";
import { backtrackForDomain, backtrackForLogs } from "./backtrack.ts";
import { climbText } from "./climb.ts";
import { debriefsSummaryOf, INACTIVE, parseDebriefRoles, planDebriefs, runWriDebrief } from "./debrief.ts";
import {
  derive,
  type Derived,
  derivedLine,
  derivedMap,
  derivedOf,
  derivedText,
  folderOf,
  overviewText,
  readerOutput,
  READERS,
  sourceOf,
} from "./derive.ts";
import { grade } from "./drafted.ts";
import {
  catalogueText,
  findingsLedger,
  type Lane,
  lanesOf,
  ownersOf,
  RECORD,
  RECORD_VERB,
  recordWith,
  REFERENCES,
  section,
  standingLines,
} from "./findings.ts";
import { INVESTIGATION, investigationIndex, LAUNCH, OVERVIEW, REPORTS, SHARED } from "./index.ts";
import {
  blankSections,
  type Campaign,
  filled,
  lanePrompt,
  movedTo,
  numbersOf,
  reportIndex,
  reportOf,
  reportPath,
  selected,
  sessionsOf,
  sharedPrompt,
  stem,
  weightOf,
} from "./investigation.ts";
import { overview } from "./read.ts";
import { analyzeRegressions, formatRegressionReport } from "./regressions.ts";
import { domainReadinessOf, formatDomainCheck } from "./trajectory.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const REGRESSIONS = "regressions.txt";
const USAGE =
  "usage: bun run wri check | regressions | read | climb | backtrack | start | lanes | collect | report | record | debrief | synthesis | findings | grade | derive | reader | index";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    log: { type: "string" },
    domain: { type: "string" },
    out: { type: "string" },
    root: { type: "string" },
    lanes: { type: "string" },
    agents: { type: "string" },
    high: { type: "string" },
    regroup: { type: "boolean" },
    "min-promo": { type: "string" },
    bench: { type: "string" },
    arm: { type: "string" },
    "with-evals": { type: "boolean" },
    task: { type: "string" },
    answer: { type: "string" },
    solve: { type: "string" },
    set: { type: "string", multiple: true },
    answers: { type: "string" },
    roles: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    login: { type: "string" },
    question: { type: "string" },
    "dry-run": { type: "boolean" },
    all: { type: "boolean" },
    verbose: { type: "boolean" },
    force: { type: "boolean" },
    snapshot: { type: "boolean" },
    window: { type: "string" },
    until: { type: "string" },
    help: { type: "boolean" },
  },
});

const namedLogs = values.log ?? (positionals[0] === "reader" ? "" : positionals.slice(1).join(","));
const resolvedLogs = await Promise.all(
  namedLogs
    .split(",")
    .filter(Boolean)
    .map(async (e) => resolve(await logAcross(e))),
);
const nameOf = (log: string, logs: readonly string[] = resolvedLogs) => campaignLabel(log, logs);
const promptPath = (out: string, lane: number) => join(out, "lanes", `${stem(lane)}-prompt.md`);
const climbOf = (logs: readonly string[]) =>
  climbText(logs.map((log) => ({ name: nameOf(log), events: readCompact(log, CALL_KINDS) })));

function oneLog(): string {
  const [log] = resolvedLogs;
  if (log === undefined || resolvedLogs.length !== 1) {
    throw new Error("name one --log");
  }
  return log;
}

function needed(name: "log" | "out"): string {
  const value = name === "log" ? namedLogs || undefined : values.out;
  if (value === undefined) {
    throw new Error(`name --${name}`);
  }
  return value;
}

async function derived(logs: readonly string[]): Promise<{ done: Derived[]; line: string }> {
  const root = derivedOf(REPO);
  const done: Derived[] = [];
  for (const log of logs) {
    done.push(await derive(log, { root, repo: REPO, force: values.force === true, readers: READERS }));
  }
  return { done, line: derivedLine(done, root) };
}

function liveOf(logs: readonly string[], running: readonly Running[]): string[] {
  const known = readable(REPO);
  return logs.filter((log) => {
    const run = known.find(({ path }) => path === log);
    return run !== undefined && stillRunning(run, running);
  });
}

function refuseRunning(logs: readonly string[], running = processes()): void {
  const live = liveOf(logs, running);
  if (live.length === 0) {
    return;
  }
  throw new Error(
    `${live.map((l) => nameOf(l)).join(", ")} may still write its log: pass --snapshot to read a frozen copy while it runs, or stop it first (\`bun run runs stop <name> --yes\`), so every lane reads one log`,
  );
}

function readinessOf(campaign: string, log: string, events: readonly LogEvent[] = read(log)) {
  const raw = values["min-promo"];
  const minPromo = raw === undefined ? undefined : Number(raw);
  if (minPromo !== undefined && (!Number.isSafeInteger(minPromo) || minPromo < 0)) {
    throw new Error(`--min-promo ${raw}: name a non-negative integer`);
  }
  return domainReadinessOf({
    campaign,
    log,
    events,
    repo: REPO,
    minPromo,
    benchName: values.bench,
    armName: values.arm,
    withEvals: values["with-evals"],
  });
}

function formatRegressionsFor(
  entries: readonly {
    readonly log: string;
    readonly events?: readonly LogEvent[];
    readonly readiness: ReturnType<typeof readinessOf>;
  }[],
): string | null {
  const withStore = entries.filter(({ readiness }) => readiness.store !== null);
  return withStore.length === 0
    ? null
    : withStore
        .map(({ log, events, readiness }) =>
          formatRegressionReport(analyzeRegressions(readiness, events ?? read(log))),
        )
        .join("\n\n");
}

function allLanesFor(catalogue: string, campaigns: readonly Campaign[]): Lane[] {
  const merged = [...lanesOf(catalogue)];
  const seen = new Set(merged.map((l) => l.number));
  for (const { name, log } of campaigns) {
    for (const lane of readinessOf(name, log).customLanes) {
      if (!seen.has(lane.number)) {
        seen.add(lane.number);
        merged.push(lane);
      }
    }
  }
  return merged;
}

function opened() {
  const out = resolve(needed("out"));
  const { logs } = parseJsonAs<{ logs: string[] }>(readFileSync(join(out, INVESTIGATION), "utf8"));
  const campaigns = logs.map((stored) => {
    const log = existsSync(stored) ? stored : movedTo(stored, readable(REPO).filter(isCampaign));
    if (log !== stored) {
      console.log(`${nameOf(stored, logs)}: its stored log is gone, read from ${log}`);
    }
    return { name: nameOf(stored, logs), log, overview: overview(read(log), receipts(log)) };
  });
  let shared = readFileSync(join(out, SHARED), "utf8");
  for (const [i, { log }] of campaigns.entries()) shared = shared.replaceAll(logs[i] ?? log, log);
  return { out, shared, campaigns };
}

async function start(): Promise<number> {
  needed("log");
  const out = resolve(needed("out"));
  if (existsSync(join(out, SHARED))) {
    throw new Error(`${out} already holds ${SHARED}`);
  }
  if (new Set(resolvedLogs.map((l) => nameOf(l))).size < resolvedLogs.length) {
    throw new Error("--log names a log twice");
  }
  const running = processes();
  const live = new Set(liveOf(resolvedLogs, running));
  const logs =
    values.snapshot === true
      ? resolvedLogs.map((log) => {
          if (!live.has(log)) {
            return log;
          }
          const to = join(out, "snapshot", nameOf(log));
          const { events } = snapshotCampaign(dirname(log), to);
          console.log(`${nameOf(log)}: froze ${String(events)} events into ${to}`);
          return join(to, LOG_FILE);
        })
      : resolvedLogs;
  refuseRunning(logs, running);
  mkdirSync(join(out, "lanes"), { recursive: true });
  const { done, line } = await derived(logs);
  const eventsByLog = new Map(logs.map((log) => [log, read(log)] as const));
  const here = hostOf(REPO);
  const trees = logs.flatMap((log) => {
    const commit = receipts(log).at(-1)?.commit;
    const events = eventsByLog.get(log) ?? [];
    const tree = commit === undefined || lastHost(events) === here ? null : treeAt(REPO, commit);
    return tree === null
      ? []
      : [`- ${nameOf(log)}: last launch checked out at \`${tree}\` (\`cd ${tree} && bun tools/...\`).`];
  });
  const texts = logs.map((log) => overviewText(log, eventsByLog.get(log) ?? [], REPO));
  const readinessList = logs.map((log) => {
    const events = eventsByLog.get(log) ?? [];
    return { log, events, readiness: readinessOf(nameOf(log, logs), log, events) };
  });
  const evalReport = formatRegressionsFor(readinessList);
  const regressionsFile = join(out, REGRESSIONS);
  const campaigns = [
    printed(
      ["campaign", "log", "events", "checkout"],
      logs.map((l) => [nameOf(l), `\`${l}\``, String(eventsByLog.get(l)?.length ?? 0), `\`${REPO}\``]),
    ),
    "",
    ...texts.map((t, i) =>
      logs.length === 1
        ? (t.trim().split("\n").at(-1) ?? "")
        : `- ${nameOf(logs[i] ?? "")}: ${t.trim().split("\n").at(-1) ?? ""}`,
    ),
    "",
    ...(trees.length > 0 ? [...trees, ""] : []),
    `Derived reader folders: ${done.map(({ dir }) => `\`${dir}/\``).join(", ")}.`,
    ...(evalReport === null
      ? []
      : [`External benchmark regression join (\`bun run wri regressions\`): \`${regressionsFile}\`.`]),
  ].join("\n");
  const text =
    logs.length === 1
      ? texts.join("")
      : texts.map((e, i) => `## ${nameOf(logs[i] ?? "")}\n\n${e}`).join("\n");
  writeFileSync(join(out, OVERVIEW), text);
  writeFileSync(join(out, INVESTIGATION), `${JSON.stringify({ logs }, null, 2)}\n`);
  if (evalReport !== null) {
    writeFileSync(regressionsFile, `${evalReport}\n`);
  }
  writeFileSync(
    join(out, SHARED),
    readFileSync(join(REFERENCES, "shared-instructions.template.md"), "utf8")
      .replace("{campaigns}", () => campaigns)
      .replace("{questions}", () =>
        section(readFileSync(join(REFERENCES, "questions.md"), "utf8"), "Questions"),
      ),
  );
  console.log(text);
  console.log(line);
  for (const { readiness } of readinessList) {
    console.log(formatDomainCheck(readiness));
  }
  console.log(`wrote ${join(out, SHARED)}: write its three blank sections, then run lanes`);
  return 0;
}

function lanes(): number {
  const { out, shared, campaigns } = opened();
  refuseRunning(campaigns.map(({ log }) => log));
  const blank = blankSections(shared);
  if (blank.length > 0) {
    throw new Error(`write these sections of ${SHARED} first: ${blank.join(", ")}`);
  }
  const catalogue = catalogueText();
  const owners = ownersOf(catalogue);
  const { open, isolated, waiting } = selected(
    allLanesFor(catalogue, campaigns),
    campaigns.flatMap(({ overview: { triggers } }) => triggers),
    values.lanes === undefined ? null : numbersOf(values.lanes),
  );
  const asked = [...open, ...isolated];
  const kept = asked.filter(
    (l) =>
      existsSync(promptPath(out, l.number)) &&
      (values.regroup !== true || existsSync(reportPath(out, l.number))),
  );
  const launched = asked.filter((l) => !kept.includes(l));
  const built = launched.filter((l) => !existsSync(promptPath(out, l.number)));
  const promos = campaigns.map(
    ({ log }) => epochsOf(readCompact(log, TRACE_KINDS)).filter(({ promoted }) => promoted !== null).length,
  );
  const count = values.agents === undefined ? Math.max(2, 1 + Math.max(0, ...promos)) : Number(values.agents);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`--agents ${String(values.agents)}: name a whole number from 1`);
  }
  mkdirSync(join(out, "lanes"), { recursive: true });
  const parts = {
    shared,
    campaigns,
    catalogue,
    owners,
    derived: derivedMap(campaigns.map(({ name, log }) => ({ name, dir: folderOf(derivedOf(REPO), log) }))),
  };
  const every = `${sharedPrompt(parts)}\n`;
  const common = join(out, "lanes", `shared-${hashJsonValue(every).slice(0, 8)}.md`);
  if (built.some((l) => !l.isolated && !l.blind)) {
    writeFileSync(common, every);
  }
  const climb = campaigns.length > 1 ? climbOf(campaigns.map(({ log }) => log)) : "";
  for (const lane of built) {
    writeFileSync(
      promptPath(out, lane.number),
      `${lanePrompt({ ...parts, lane, report: reportPath(out, lane.number), climb, common })}\n`,
    );
  }
  const groups = sessionsOf(launched, count);
  const high = values.high === undefined ? null : Number(values.high);
  if (high !== null && (!Number.isInteger(high) || high < 0 || high > groups.length)) {
    throw new Error(`--high ${String(values.high)}: name a whole number from 0 to ${String(groups.length)}`);
  }
  const heaviest = new Set(groups.toSorted((a, b) => weightOf(b) - weightOf(a)).slice(0, high ?? 0));
  const sessions = groups.map((g) => {
    const lead = stem(Math.min(...g.map((l) => l.number)));
    const prompts = g.map((l) => `\`${promptPath(out, l.number)}\``).join(", then ");
    return {
      name:
        g.length === 1
          ? `lane_${lead}`
          : `${[...new Set(g.map((l) => l.label))].join("_").slice(0, 44)}_${lead}`,
      task:
        g.length === 1
          ? `Read ${prompts} and do exactly what it says.`
          : `Read ${prompts}, one at a time, and do exactly what each says: read a lane's evidence and write its report before you open the next prompt.`,
      ownedPaths: g.map((l) => reportPath(out, l.number)),
      ...(high === null ? {} : { effort: heaviest.has(g) ? "high" : "medium" }),
    };
  });
  const first = join(out, LAUNCH);
  const launch = existsSync(first)
    ? join(out, `launch-${launched.map((l) => stem(l.number)).join("-")}.json`)
    : first;
  if (sessions.length > 0) {
    writeFileSync(
      launch,
      `${JSON.stringify({ workdir: REPO, sandbox: "workspace-write", search: false, sessions }, null, 2)}\n`,
    );
  }
  console.log(`${plural(built.length, "lane")} built: ${built.map((l) => l.number).join(", ")}`);
  for (const [i, g] of groups.entries()) {
    const s = sessions[i];
    console.log(
      `session ${s?.name ?? ""}: lanes ${g.map((l) => l.number).join(", ")}, weight ${weightOf(g).toFixed(1)}${s !== undefined && "effort" in s ? `, ${s.effort} effort` : ""}`,
    );
  }
  for (const l of kept) {
    console.log(`lane ${String(l.number)}: built before, kept`);
  }
  for (const l of waiting) {
    console.log(
      `lane ${String(l.number)} has its trigger and runs alone: read what it waits on, then build it with --lanes ${String(l.number)}`,
    );
  }
  console.log(
    sessions.length === 0
      ? "nothing to launch"
      : `${launch}: ${plural(sessions.length, "session")} to launch\nwhile they work: bun ${RECORD_VERB} --out ${out}`,
  );
  return 0;
}

function collected({ out, campaigns, shared }: ReturnType<typeof opened>) {
  const catalogue = catalogueText();
  const [owners, all, names] = [
    ownersOf(catalogue),
    allLanesFor(catalogue, campaigns),
    campaigns.map(({ name }) => name),
  ];
  return {
    unframed: new Set(all.filter((l) => l.blind || l.isolated).map((l) => l.number)),
    reports: all
      .filter((l) => existsSync(promptPath(out, l.number)))
      .map((l) =>
        reportOf(
          l,
          existsSync(reportPath(out, l.number)) ? readFileSync(reportPath(out, l.number), "utf8") : null,
          owners,
          names,
          shared,
        ),
      ),
  };
}

function collect(): number {
  const inv = opened();
  const { reports, unframed } = collected(inv);
  const index = reportIndex(reports, (l) => reportPath(inv.out, l), inv.campaigns, inv.shared, unframed);
  writeFileSync(join(inv.out, REPORTS), `# Reports\n\n${index}\n`);
  console.log(index);
  const [open, omitted] = [
    reports.filter(({ state }) => state !== "ok").length,
    reports.filter(({ verdict }) => verdict === "omitted").length,
  ];
  console.log(
    `${open === 0 ? "every report is in" : `${plural(open, "report")} missing or invalid`}; ${String(reports.length - omitted)} read, ${String(omitted)} omitted`,
  );
  return open === 0 && reports.length > 0 ? 0 : 1;
}

function record(): number {
  const inv = opened();
  const path = join(inv.out, RECORD);
  const decoder = new TextDecoder();
  const { text, failed } = recordWith(
    existsSync(path) ? readFileSync(path, "utf8") : "",
    inv.campaigns.map(({ name }) => name),
    () => {
      const { reports } = collected(inv);
      return `${new Date().toISOString()}, ${String(reports.filter(({ state }) => state !== "missing").length)} of ${String(reports.length)} lane reports written`;
    },
    (words) => {
      const ran = runSync([capturedExecPath, ...words], { cwd: REPO });
      return { exitCode: ran.exitCode, text: decoder.decode(ran.stdout) + decoder.decode(ran.stderr) };
    },
  );
  writeFileSync(path, text);
  console.log(
    failed.length === 0
      ? `${path}: every read is made`
      : `${path}: failed and still owed: ${failed.join("; ")}`,
  );
  return failed.length === 0 ? 0 : 1;
}

async function synthesis(): Promise<number> {
  const inv = opened();
  const { reports, unframed } = collected(inv);
  const path = join(inv.out, "synthesis-prompt.md");
  const history = (
    await backtrackForLogs(
      inv.campaigns.map(({ log }) => log),
      REPO,
    )
  ).join("\n");
  const regFile = join(inv.out, REGRESSIONS);
  const fresh = formatRegressionsFor(
    inv.campaigns.map(({ name, log }) => ({ log, readiness: readinessOf(name, log) })),
  );
  if (fresh !== null) {
    writeFileSync(regFile, `${fresh}\n`);
  }
  writeFileSync(
    path,
    filled(readFileSync(join(REFERENCES, "synthesis.template.md"), "utf8"), {
      out: inv.out,
      synthesis: join(inv.out, "synthesis.md"),
      overview: readFileSync(join(inv.out, OVERVIEW), "utf8").trim(),
      history,
      evalRegressions:
        fresh ??
        (existsSync(regFile)
          ? readFileSync(regFile, "utf8").trim()
          : "No external benchmark store configured for these campaigns."),
      debriefs: debriefsSummaryOf(inv.out),
      reports: reportIndex(reports, (l) => reportPath(inv.out, l), inv.campaigns, inv.shared, unframed),
      sharedInstructions: inv.shared.replaceAll(/<!--[\s\S]*?-->\n?/gu, "").trim(),
      register: standingLines(),
    }),
  );
  const gaps = reports.filter(({ state }) => state !== "ok").map(({ lane }) => lane);
  if (gaps.length > 0) {
    console.log(`rendered over gaps: lane ${gaps.join(", ")}`);
  }
  console.log(`One line to hand the session: Read \`${path}\` and do exactly what it says.`);
  return 0;
}

async function debrief(): Promise<number> {
  const out = resolve(needed("out"));
  let campaigns: { name: string; log: string }[];
  if (resolvedLogs.length > 0) {
    campaigns = resolvedLogs.map((log) => ({ name: nameOf(log), log }));
    if (existsSync(join(out, INVESTIGATION))) {
      const allowed = new Set(opened().campaigns.map(({ log }) => resolve(log)));
      const foreign = campaigns.find(({ log }) => !allowed.has(resolve(log)));
      if (foreign !== undefined) {
        throw new Error(
          `--log ${foreign.name} is not part of the investigation at ${out}; use a fresh --out or omit --log`,
        );
      }
    }
  } else {
    campaigns = opened().campaigns.map(({ name, log }) => ({ name, log }));
  }
  if (new Set(campaigns.map(({ name }) => name)).size < campaigns.length) {
    throw new Error("--log names a log twice");
  }
  refuseRunning(campaigns.map(({ log }) => log));
  const roles = parseDebriefRoles(values.roles);
  const input = {
    campaigns,
    out,
    roles,
    modelOverride: values.model,
    effort: values.effort,
    login: values.login,
    question: values.question,
  };
  const { entries, indexPath } =
    values["dry-run"] === true
      ? { entries: planDebriefs(input), indexPath: null }
      : await runWriDebrief(input);
  for (const e of entries) {
    const detail =
      e.status === "skipped"
        ? `skipped (${INACTIVE})`
        : `${e.status} ${e.session} [${e.model}] (${String(e.retainedBlocks)}/${String(e.totalBlocks)} blocks${e.compactedAt === null ? "" : `, compacted @${String(e.compactedAt)}`}) $${e.billed.toFixed(2)} -> ${e.outPath}`;
    console.log(`${e.campaign} ${e.role}: ${detail}`);
  }
  if (indexPath !== null) console.log(`wrote ${indexPath}`);
  return entries.some(({ status }) => status === "failed") ? 1 : 0;
}

function runCheckVerb(): number {
  needed("log");
  const list = resolvedLogs.map((l) => readinessOf(nameOf(l), l));
  console.log(list.map(formatDomainCheck).join("\n\n"));
  return Number(list.some((r) => r.ablationNeeded));
}

async function main(): Promise<number> {
  const [verb] = positionals;
  if (values.help === true) {
    console.log(USAGE);
    return 0;
  }
  const handlers: Record<string, () => Promise<number> | number> = {
    check: runCheckVerb,
    regressions: () => {
      needed("log");
      const reports = resolvedLogs.map((l) => {
        const events = read(l);
        return analyzeRegressions(readinessOf(nameOf(l), l, events), events);
      });
      console.log(reports.map(formatRegressionReport).join("\n\n"));
      return Number(reports.some((r) => r.status === "ablation-needed"));
    },
    read: () => {
      const log = oneLog();
      console.log(overviewText(log, read(log), REPO));
      return 0;
    },
    reader: async () => {
      const reader = READERS.find((e) => e.name === positionals[1]);
      if (reader === undefined) {
        throw new Error(`name a reader: ${READERS.map((e) => e.name).join(", ")}`);
      }
      const { text, ok } = await readerOutput(reader, sourceOf(oneLog(), REPO));
      runtimeProcess.stdout.write(text);
      return ok ? 0 : 1;
    },
    grade: () =>
      grade({
        log: oneLog(),
        task: values.task,
        answer: values.answer,
        solve: values.solve,
        set: values.set ?? [],
        answers: values.answers,
      }),
    derive: async () => {
      const logs =
        values.all === true
          ? readable(REPO)
              .filter((r) => isCampaign(r) && r.seed !== true)
              .map(({ path }) => path)
          : resolvedLogs;
      if (logs.length === 0) {
        throw new Error("name --log or --all");
      }
      const { done, line } = await derived(logs);
      if (values.verbose === true) {
        console.log(derivedText(done));
      }
      console.log(line);
      return done.some(({ failed }) => failed.length > 0) ? 1 : 0;
    },
    findings: () => {
      const root = resolve(values.root ?? join(mainTree(REPO), ".ana", "wri"));
      console.log(
        findingsLedger(
          root,
          values.until === undefined ? Date.now() : Date.parse(`${values.until}T00:00:00Z`),
          Number(values.window ?? "7"),
        ).join("\n"),
      );
      return 0;
    },
    index: () => {
      const root = resolve(values.root ?? join(mainTree(REPO), ".ana", "wri"));
      const out = resolve(values.out ?? join(root, "INDEX.md"));
      const { text, parsed, rows } = investigationIndex(root, { runs: readable(REPO), now: Date.now() });
      writeFileSync(out, text);
      console.log(
        `wrote ${out}: ${plural(rows.investigations, "investigation")} (${Object.entries(parsed)
          .map(([k, v]) => `${String(v)} ${k}`)
          .join(", ")}), ${plural(rows.runs, "recent campaign")}`,
      );
      return 0;
    },
    backtrack: async () => {
      if (values.domain !== undefined && values.domain !== "") {
        console.log((await backtrackForDomain(values.domain, REPO)).join("\n"));
        return 0;
      }
      needed("log");
      console.log((await backtrackForLogs(resolvedLogs, REPO)).join("\n"));
      return 0;
    },
    climb: () => {
      needed("log");
      console.log(climbOf(resolvedLogs));
      return 0;
    },
    report: () => {
      const named = values.lanes === undefined ? null : new Set(numbersOf(values.lanes));
      const reports = collected(opened()).reports.filter(({ lane }) => named === null || named.has(lane));
      for (const { lane, state, faults } of reports) {
        console.log(`lane ${String(lane)}: ${state}${faults.length === 0 ? "" : `, ${faults.join("; ")}`}`);
      }
      return reports.length > 0 && reports.every(({ state }) => state === "ok") ? 0 : 1;
    },
    start,
    lanes,
    collect,
    record,
    debrief,
    synthesis,
  };
  const step = verb === undefined ? undefined : handlers[verb];
  if (step === undefined) {
    throw new Error(USAGE);
  }
  return await step();
}

try {
  runtimeProcess.exitCode = await main();
} catch (error) {
  if (!(error instanceof Error) || error.constructor !== Error) {
    throw error;
  }
  console.error(error.message);
  runtimeProcess.exitCode = 2;
}
