import { openingOf } from "#src/campaign/opening.ts";
import { unaudited } from "#src/campaign/scheduler.ts";
import {
  authoredFaults,
  type Checker,
  checkerDigest,
  frozenChecker,
  isAuthoredInstrument,
  JUDGE,
  liveChecker,
  readChecker,
} from "#src/kernel/acceptance.ts";
import { contractHash, hasJudge } from "#src/kernel/contract.ts";
import { append, eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { type Brief, OBJECTIVE, readBrief } from "#src/kernel/verify.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keyIfDefined, keysIf } from "#src/meta/optional-key.ts";
import { join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { plural } from "#src/meta/text.ts";
import { openCampaign, PACK_OPTIONS, packNamed } from "../campaign/campaign.ts";
import { packControls, toolOnPath, unitBaselineInteriorFaults } from "../campaign/exam.ts";
import { assertKnownReviewer, type Campaign } from "../campaign/round.ts";

const OPTIONS = {
  ...PACK_OPTIONS,
  admit: { type: "string" },
  "admit-authored": { type: "boolean", default: false },
  "admit-judge": { type: "boolean", default: false },
  jobs: { type: "string", default: "4" },
  freeze: { type: "boolean", default: false },
  despite: { type: "string" },
} as const;

type Reading = Awaited<ReturnType<typeof readChecker>>;

interface AcceptOpts {
  readonly admit?: readonly string[] | undefined;
  readonly authored?: boolean;
  readonly judge?: boolean;
  readonly freeze?: boolean;
  readonly despite?: string | undefined;
  readonly jobs?: number;
}

export function keepReading(
  log: string,
  checker: Checker,
  reading: Reading,
  word: {
    readonly admitted: ReadonlySet<string>;
    readonly authored: boolean;
    readonly judge: boolean;
    readonly freeze: boolean;
    readonly despite: string;
  },
): { readonly faults: readonly string[]; readonly frozen: boolean } {
  const { runs, checks, idle, unformed, rejected } = reading;
  const admitted = new Set([
    ...word.admitted,
    ...checks.flatMap(({ id, instrument }) =>
      (word.authored && isAuthoredInstrument(instrument)) || (word.judge && instrument === JUDGE) ? [id] : [],
    ),
  ]);
  const faults = [...reading.faults, ...authoredFaults(checks, admitted)];
  append(log, "checker.read", {
    ...checker,
    controls: runs.length,
    rows: checks.map((row) => ({ ...row, missing: [...row.missing] })),
    doNothing:
      unformed === null
        ? {
            answer: idle,
            tasks: rejected.length,
            rejected: reading.idleRejections,
          }
        : { unformed },
    admitted: [...admitted],
    faults: [...faults],
    ...keyIfDefined("notes", reading.notes.length > 0 ? [...reading.notes] : undefined),
  });
  const frozen = word.freeze && (faults.length === 0 || word.despite !== "");
  if (frozen && frozenChecker(read(log)) === null) {
    append(log, "contract.frozen", {
      ...checker,
      ...keyIfDefined("despite", word.despite !== "" ? word.despite : undefined),
      ...keysIf(faults.length > 0, () => ({ faults: faults.length })),
      ...keyIfDefined("admitted", admitted.size > 0 ? [...admitted] : undefined),
    });
  }
  return { faults, frozen };
}

function printAcceptSummary(
  reading: Reading,
  faults: readonly string[],
  afterChecker: Checker,
  opts: { readonly freeze?: boolean },
  frozen: boolean,
): number {
  const { runs, checks, idle, unformed, rejected } = reading;
  console.log(`${String(runs.length)} controls twice`);
  if (unformed === null) {
    console.log(
      `the do-nothing answer ${capturedJsonStringify(idle)}: rejected on ${String(reading.idleRejections)} of ${plural(rejected.length, "task")}`,
    );
  }
  console.log("check\tinstrument\tpassed\trefused\tcontrols refused of those naming it");
  for (const row of checks) {
    console.log(
      `${row.id}\t${row.instrument}\t${String(row.passed)}\t${String(row.refused)}\t${String(row.caught)} of ${String(row.named)}`,
    );
  }
  for (const fault of faults) console.log(`fault: ${fault}`);
  for (const note of reading.notes) console.log(`note: ${note}`);
  console.log(faults.length === 0 ? "no fault" : `${String(faults.length)} faults`);
  if (opts.freeze === true && !frozen) {
    console.log(
      "not frozen: the reading holds a fault. It is yours to freeze all the same: say why with --despite",
    );
    return 1;
  }
  if (frozen) {
    console.log(
      `frozen${faults.length > 0 ? ` despite ${plural(faults.length, "fault")}` : ""}: contract ${afterChecker.contract}, check program ${afterChecker.checks}`,
    );
    return 0;
  }
  return faults.length === 0 ? 0 : 1;
}

function resolveAdmittedSet(
  brief: Brief,
  campaign: Campaign,
  events: readonly LogEvent[],
  openedChecker: Checker,
  opts: AcceptOpts,
): Set<string> {
  const admitted = new Set(opts.admit);
  const judgedIds = new Set(
    (brief.objective?.items ?? []).flatMap((item) => (item.kind === "judge" ? [item.id] : [])),
  );
  const known = new Set([
    ...brief.truthChecks.map((check) => check.id),
    ...(brief.objective === undefined ? [] : [OBJECTIVE.id]),
    ...judgedIds,
  ]);
  const unknown = [...admitted].filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(`--admit names ${unknown.join(", ")}, and the check program holds no such check`);
  }
  const reviewer = openingOf(events)?.seats.reviewer;
  const touchesJudge = opts.judge === true || [...admitted].some((id) => judgedIds.has(id));
  if (touchesJudge && hasJudge(campaign.contract.objective) && reviewer !== null && reviewer !== undefined) {
    assertKnownReviewer(reviewer.model, "--admit-judge: ");
  }
  const frozenNow = frozenChecker(events);
  const frozenAdmitted = eventsOf(events, "contract.frozen").at(-1)?.event.data.admitted;
  if (
    opts.freeze !== true &&
    frozenNow !== null &&
    checkerDigest(frozenNow) === checkerDigest(openedChecker) &&
    Array.isArray(frozenAdmitted)
  ) {
    for (const id of frozenAdmitted) {
      if (isString(id) && known.has(id)) admitted.add(id);
    }
  }
  return admitted;
}

export async function runAccept(campaign: Campaign, opts: AcceptOpts): Promise<number> {
  const { tasks, log, contract, bundle } = campaign;
  const brief = readBrief(campaign.checks);
  const events = read(log);
  const tree = { checks: campaign.checks, tools: join(bundle, ".toolchain") };
  const captured = campaign.verify.identity;
  const openedChecker: Checker =
    captured === undefined
      ? campaign.checker
      : { contract: contractHash(contract), checks: captured.checks, tools: captured.tools };
  const admitted = resolveAdmittedSet(brief, campaign, events, openedChecker, opts);
  const before = checkerDigest(liveChecker(contract, tree));
  const despite = opts.despite?.trim() ?? "";
  const strictFreeze = opts.freeze === true && despite === "";
  if (strictFreeze) {
    if (before !== checkerDigest(openedChecker)) {
      throw new Error("--freeze refused: exam instrument changed since verifier opened");
    }
    const reviewer = openingOf(events)?.seats.reviewer;
    const auditError = unaudited(events, before, reviewer !== null && reviewer !== undefined);
    if (auditError !== null) {
      throw new Error(`--freeze refused: the drafted exam has an unaudited draft failure (${auditError})`);
    }
  }
  const reading = await readChecker({
    verify: campaign.verify,
    brief,
    contract,
    tasks,
    controls: packControls(bundle),
    found: toolOnPath(bundle),
    width: opts.jobs ?? Number(OPTIONS.jobs.default),
    ...(opts.freeze === true ? {} : { probes: false as const }),
  });
  const afterChecker = liveChecker(contract, tree);
  if (strictFreeze && checkerDigest(afterChecker) !== before) {
    throw new Error("--freeze refused: exam instrument changed during checker read");
  }
  const interior = opts.freeze === true ? unitBaselineInteriorFaults(contract, tasks, reading.runs) : [];
  const checked = interior.length === 0 ? reading : { ...reading, faults: [...reading.faults, ...interior] };
  const { faults, frozen } = keepReading(log, openedChecker, checked, {
    admitted,
    authored: opts.authored === true,
    judge: opts.judge === true,
    freeze: opts.freeze === true,
    despite,
  });
  return printAcceptSummary(reading, faults, afterChecker, opts, frozen);
}

async function acceptCommand(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  return runAccept(await openCampaign(packNamed(values)), {
    admit: (values.admit ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
    authored: values["admit-authored"],
    judge: values["admit-judge"],
    freeze: values.freeze,
    despite: values.despite,
    jobs: Number(values.jobs),
  });
}

if (import.meta.main) runtimeProcess.exitCode = await acceptCommand(Bun.argv.slice(2));
