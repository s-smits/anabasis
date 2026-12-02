/**
 * One Builder session over a campaign, with no comparison after it.
 *
 *   bun tools/campaign/session.ts --name truss --session b-2 --builder claude/claude-opus-5-5 --cap 150
 */
import { parseArgs } from "#src/meta/process.ts";
import { packNamed } from "./campaign.ts";
import { campaignFor, runSession, type Seated, SESSION_OPTIONS, solved } from "./round.ts";
import { FORK_OPTIONS } from "./seat-fork.ts";

const OPTIONS = { ...SESSION_OPTIONS, ...FORK_OPTIONS } as const;

export async function sessionCommand(args: readonly string[], seated: Seated = solved) {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const { session } = values;
  const pack = packNamed(values, " and --session");
  if (session === undefined) throw new Error("name --session, the id the session takes in the log");
  const { cap, setting, campaign } = await campaignFor(values, pack, seated);
  return runSession({
    campaign,
    setting,
    cap,
    session,
    parent: values.parent,
    builder:
      values.builder === undefined ? null : { model: values.builder, effort: values["builder-effort"] },
    reviewer:
      values.reviewer === undefined ? null : { model: values.reviewer, effort: values["reviewer-effort"] },
    minutes: Number(values.minutes),
    turns: Number(values.turns),
    practiceSolves: Number(values["practice-solves"]),
    pastStop: values["past-stop"],
    fork: values,
    seated,
  });
}

if (import.meta.main) await sessionCommand(Bun.argv.slice(2));
