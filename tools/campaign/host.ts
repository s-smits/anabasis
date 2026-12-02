/**
 * Host pacing and wait guards: load/concurrency/reserve gating (`gated`), pause polling
 * (`waitPaused`), and network crash backoff (`waitCrashed`).
 */
import { CRASHES_IN_A_ROW } from "#src/campaign/scheduler.ts";
import { crashedRun } from "#src/campaign/state.ts";
import { affords, flying, inFlight } from "#src/campaign/opening.ts";
import { PAUSE, paused } from "#src/campaign/signal.ts";
import { append, eachEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { availableParallelism, loadavg } from "#src/meta/os.ts";
import { waiting, waitOut } from "#src/solver/run.ts";
import { type Seated, solved } from "./round.ts";

export interface Host {
  readonly load: () => number;
  readonly cores: number;
  readonly waitMs: number;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

export const HOST: Host = {
  load: () => loadavg()[0] ?? 0,
  cores: availableParallelism(),
  waitMs: 30_000,
};

const LOOKS = 60;
const PAUSE_POLL_MS = 5000;
const NETWORK_WAITS_MS = [60_000, 300_000];
const NETWORK =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|ETIMEDOUT|ConnectionRefused|FailedToOpenSocket|Cloudflare)\b/;
const WAITED = "campaign.waited";
const SCRIPTED: Host = { load: () => 0, cores: 1, waitMs: 1000 };

function isPaused(log: string, began: number, now: number, wallSeconds: number): boolean {
  let hasPause = false;
  eachEvent(
    log,
    ({ data }, index) => {
      if (index >= began && data.word === PAUSE) hasPause = true;
    },
    (kind) => kind !== "campaign.word",
  );
  return hasPause && paused(read(log), began, now, wallSeconds);
}

export function gated(
  {
    seated,
    loaded,
    host = seated === solved ? HOST : SCRIPTED,
  }: { readonly seated: Seated; readonly host?: Host | undefined; readonly loaded: boolean },
  log: string,
  began = read(log).length,
): Seated {
  const clock = host.now ?? Date.now;
  const pausing = (wallSeconds: number) => isPaused(log, began, clock(), wallSeconds);
  return (campaign, given) => {
    const seats = seated(campaign, given);
    return {
      ...seats,
      solve: async (task, harness, kill, comparison) => {
        kill?.throwIfAborted();
        if (inFlight(log) > 0 && !affords(log, 1)) {
          console.log(
            `a solve of ${task.taskId} waits for the campaign's reserve while others are in flight`,
          );
        }
        let [looks, load, ms] = [0, 0, 0];
        for (;;) {
          const [now, flown] = [loaded || looks >= LOOKS ? 0 : host.load(), inFlight(log)];
          const full =
            flown >= campaign.limits.concurrency ||
            (flown > 0 && !affords(log, 1)) ||
            pausing(campaign.limits.wallSeconds);
          if (kill?.aborted === true || (now <= host.cores && !full)) break;
          if (now > host.cores && (looks += 1) === 1) {
            load = now;
            console.log(
              `the host's load is ${load.toFixed(1)} on ${String(host.cores)} cores: a solve of ${task.taskId} waits until it is at or under them, at most half an hour, or pass --loaded`,
            );
          }
          const slept = clock();
          await waiting(host.waitMs, kill, host.sleep);
          if (now > host.cores) ms += clock() - slept;
        }
        if (looks > 0) {
          append(log, WAITED, {
            task: task.taskId,
            harness: harness.digest,
            ...keyIfDefined("comparison", comparison),
            load,
            cores: host.cores,
            ms,
          });
        }
        kill?.throwIfAborted();
        return flying(log, () => seats.solve(task, harness, kill, comparison));
      },
    };
  };
}

export async function waitCrashed(log: string, host: Host = HOST): Promise<void> {
  const events = read(log, TRACE_KINDS);
  const { count, crash } = crashedRun(events);
  if ((await waitOut(log, crash, host.sleep)) || crash === null || !NETWORK.test(crash)) return;
  if (count === 0 || count >= CRASHES_IN_A_ROW) return;
  const ended = events.findLastIndex(({ kind }) => kind === "exam.finished" || kind === "build.finished");
  if (events.slice(ended + 1).some(({ kind, data }) => kind === WAITED && data.for === "network")) return;
  const ms = NETWORK_WAITS_MS[Math.min(count, NETWORK_WAITS_MS.length) - 1] ?? 0;
  console.log(
    `the network failed the last session: the campaign waits ${String(ms / 60_000)} minutes, then goes on`,
  );
  append(log, WAITED, { for: "network", ms });
  await waiting(ms, undefined, host.sleep);
}

export async function waitPaused(
  log: string,
  began: number,
  wallSeconds: number,
  options: {
    readonly host?: Host | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly within?: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
  } = {},
): Promise<boolean> {
  const { host = HOST, signal, within = (work) => work() } = options;
  const waitMs = Math.min(host.waitMs, PAUSE_POLL_MS);
  const clock = host.now ?? Date.now;
  const shouldWait = () => signal?.aborted !== true && isPaused(log, began, clock(), wallSeconds);
  let waited = false;
  while (shouldWait()) {
    waited = true;
    await within(() => waiting(waitMs, signal, host.sleep));
  }
  return waited;
}
