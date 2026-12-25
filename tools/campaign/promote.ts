import { unpromoted } from "#src/campaign/scheduler.ts";
import { openingOf, planOf } from "#src/campaign/opening.ts";
import { append, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import { comparedAs, opponentOf, promoted } from "#src/kernel/reports.ts";
import { keyIfDefined } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { namesOf } from "#src/campaign/admission.ts";
import { harnessNamed, resolveCheckpoint, starter } from "./campaign.ts";
import { COMPARISON_OPTIONS } from "./round.ts";

const OPTIONS = {
  name: { type: "string" },
  harness: { type: "string" },
  yes: { type: "boolean", default: false },
  despite: { type: "string" },
} as const;

export async function runPromote(
  log: string,
  harness: string,
  mode: "record" | "dry-run" = "dry-run",
  rawDespite?: string,
): Promise<number> {
  const campaign = { log, states: join(dirname(log), "states") };
  const events = readCompact(log, TRACE_KINDS);
  const [kept, least] = [await resolveCheckpoint(campaign, "--harness", harness), await starter(campaign)];
  const now = opponentOf(events) ?? least.digest;
  const names = namesOf(events);
  const said = (digest: string) =>
    digest === least.digest ? "the starter" : `${names.get(digest) ?? "harness"} ${digest}`;
  if (kept.digest === now && now === (promoted(events) ?? least.digest)) {
    console.log(`${said(kept.digest)} stands already: no other harness is promoted over it`);
    return 0;
  }
  const rests = comparedAs(events, kept.digest);
  console.log(`the reference harness is ${said(now)}`);
  console.log(
    rests.length === 0
      ? `no comparison on record measured ${said(kept.digest)}`
      : `${said(kept.digest)} was measured in:`,
  );
  for (const { comparison, against, reading } of rests) {
    console.log(`  ${comparison}: against ${said(against)}, read ${reading}`);
  }
  const plan = planOf(events, {
    unprepared: false,
    level: Number(openingOf(events)?.terms.level ?? COMPARISON_OPTIONS.level.default),
  });
  const why = kept.digest === least.digest ? null : unpromoted(events, plan, kept.digest);
  if (why !== null) console.log(`the plan would not promote it now: ${why}`);
  if (mode !== "record") {
    console.log("nothing is recorded without --yes");
    return 0;
  }
  const despite = rawDespite?.trim() ?? "";
  if (why !== null && despite === "") {
    console.log(
      'not promoted: a harness is only promoted after beating the reference harness in a comparison. To override manually, pass --despite "<why>"',
    );
    return 1;
  }
  const from = kept.digest === now ? (rests.at(-1)?.against ?? least.digest) : now;
  append(log, "harness.promoted", {
    harness: kept.digest,
    from,
    rests: rests.filter(({ against }) => against === from),
    ...keyIfDefined("despite", why === null ? undefined : despite),
  });
  console.log(
    `${said(kept.digest)} is the reference harness from here on: a comparison that names no --reference is made against it`,
  );
  return 0;
}

export async function promoteCommand(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const { log, harness } = harnessNamed(values);
  return runPromote(log, harness, values.yes ? "record" : "dry-run", values.despite);
}

if (import.meta.main) runtimeProcess.exitCode = await promoteCommand(Bun.argv.slice(2));
