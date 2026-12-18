import { existsSync, mkdirSync } from "#src/meta/filesystem.ts";
import { hold, release } from "#src/meta/holder.ts";
import { dirname, join } from "#src/meta/path.ts";

export async function runLockedCampaign<T>(
  log: string,
  name: string,
  dryRun: boolean,
  run: (lockNow: () => void) => Promise<T>,
): Promise<T> {
  const lock = join(dirname(log), "campaign.lock");
  let locked = false;
  const acquire = (): void => {
    if (dryRun || locked) return;
    mkdirSync(dirname(lock), { recursive: true });
    if (!hold(lock)) {
      throw new Error(`campaign ${name} is already held by another live campaign process`);
    }
    locked = true;
  };
  if (existsSync(dirname(log))) acquire();
  try {
    return await run(acquire);
  } finally {
    if (locked) release(lock);
  }
}
