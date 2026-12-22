import { processAnswers, runtimeProcess } from "#src/meta/process.ts";

export async function waitFor(check: () => boolean, seconds = 20): Promise<void> {
  const deadline = performance.now() + seconds * 1000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error("condition did not settle");
    await Bun.sleep(20);
  }
}

export async function leftAlive(pids: readonly number[], seconds = 5): Promise<number[]> {
  await waitFor(() => !pids.some(processAnswers), seconds).catch(() => undefined);
  const left = pids.filter(processAnswers);
  for (const pid of left) runtimeProcess.kill(pid, "SIGKILL");
  return left;
}
