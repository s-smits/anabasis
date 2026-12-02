/**
 * One comparison of two harnesses a campaign keeps, on its held-out tasks, with no Builder session.
 *
 *   bun tools/campaign/checkpoint.ts --name truss --id g-2 --target 8 --cap 437
 */
import type { Report } from "#src/campaign/comparison.ts";
import { parseArgs } from "#src/meta/process.ts";
import { PACK_OPTIONS, packNamed } from "./campaign.ts";
import { campaignFor, COMPARISON_OPTIONS, runCheckpoint, type Seated, solved } from "./round.ts";
import { SETTING_OPTIONS } from "./setting.ts";

const STANDALONE_OPTIONS = {
  ...PACK_OPTIONS,
  id: { type: "string" },
  new: { type: "string", default: "latest" },
  ...SETTING_OPTIONS,
  ...COMPARISON_OPTIONS,
} as const;

export async function checkpointCommand(args: readonly string[], seated: Seated = solved): Promise<Report> {
  const { values } = parseArgs({ args: [...args], options: STANDALONE_OPTIONS });
  const { id } = values;
  const pack = packNamed(values, " and --id");
  if (id === undefined) throw new Error("name --id, the id the comparison takes in the log");
  const { cap, setting, campaign } = await campaignFor(values, pack, seated);
  return runCheckpoint({
    campaign,
    setting,
    cap,
    id,
    reference: values.reference,
    fresh: values.new,
    level: Number(values.level),
    defects: Number(values.defects),
    reviewer:
      values.reviewer === undefined ? null : { model: values.reviewer, effort: values["reviewer-effort"] },
    predict: values.predict,
    pastStop: values["past-stop"],
    seated,
  });
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    const flags = Object.keys(STANDALONE_OPTIONS)
      .map((name) => `--${name}`)
      .join(" ");
    console.log(`bun tools/campaign/checkpoint.ts --name <name> --id <id> [options]\n  options: ${flags}`);
  } else {
    await checkpointCommand(args);
  }
}
