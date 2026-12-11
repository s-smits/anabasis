import { openingOf } from "#src/campaign/opening.ts";
import { SIGNAL_KINDS } from "#src/campaign/signal.ts";
import type { SignalKind } from "#src/campaign/signal.ts";
import { append, read } from "#src/kernel/log.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { campaignLog } from "./campaign.ts";

const OPTIONS = {
  name: { type: "string" },
  stop: { type: "string" },
  tasks: { type: "string" },
  budget: { type: "string" },
} as const;

export function wordCommand(args: readonly string[]): SignalKind {
  const { values } = parseArgs({ args: [...args], options: OPTIONS });
  const { name, stop, tasks, budget } = values;
  const [word, ...more] = SIGNAL_KINDS.filter((kind) => values[kind] !== undefined);
  if (name === undefined || word === undefined || more.length > 0) {
    throw new Error('name --name and one word: --stop "<why>", --tasks "<why>" or --budget <dollars>');
  }
  const log = campaignLog(name);
  if (!existsSync(log) || openingOf(read(log)) === null) {
    throw new Error(
      `campaign ${name} has no opening on record, so no command of its own reads a word left for it: tools/campaign/harness-builder.ts opens one`,
    );
  }
  const dollars = budget === undefined ? undefined : Number(budget);
  if (dollars !== undefined && (!Number.isFinite(dollars) || dollars <= 0)) {
    throw new Error(`--budget ${String(budget)}: the campaign's total is a number of dollars above nothing`);
  }
  append(log, "campaign.word", {
    word,
    ...keyIfDefined("why", (stop ?? tasks)?.trim()),
    ...keyIfDefined("dollars", dollars),
  });
  console.log(`left for campaign ${name}: ${word}. It is read at the next move's boundary`);
  return word;
}

if (import.meta.main) {
  wordCommand(Bun.argv.slice(2));
  runtimeProcess.exitCode = 0;
}
