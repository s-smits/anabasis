import { hold, holderOf, release } from "../../src/meta/holder.ts";
import { join } from "../../src/meta/path.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { benchesForRoot, checkPlaces, namedPlaces } from "../runs/host-config.ts";
import type { Place } from "../runs/host-config.ts";
import { git, lines, short } from "./gate.ts";
import type { Proof } from "./gate.ts";
import { beneath, chainAbove, openPulls } from "./pulls.ts";
import type { Pull } from "./pulls.ts";

interface Claim {
  readonly note: string;
  readonly over: (held: string) => boolean;
}

export class Refusal extends Error {}
export class Moved extends Refusal {}

const WATCH_MS = Number(runtimeProcess.env.ANA_LAND_WATCH_MS) || 60_000;
const KINDS = ["proving", "sanitizing", "merging"];
const LAND_ALL_CONCURRENCY = 4;

export async function holdAlone(
  root: string,
  say: (line: string) => void,
  pauseMs = 15_000,
  claim: Claim | null = null,
): Promise<() => void> {
  const [common = ""] = lines(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const lock = join(common, "ana-land.lock");
  let ended = 0;
  for (let looks = 0; ; looks += 1) {
    if (hold(lock, claim?.note)) return () => release(lock);
    const found = holderOf(lock);
    if (found === null) continue;
    if (ended !== found.pid && found.note !== "" && claim?.over(found.note) === true) {
      ended = found.pid;
      say(
        `another land (pid ${String(found.pid)}, ${found.note}) covers less than this one; ending it, its passes kept`,
      );
      runtimeProcess.kill(found.pid, "SIGTERM");
      await Bun.sleep(Math.min(pauseMs, 1000));
      continue;
    }
    if (looks % 20 === 0) {
      say(`another land (pid ${String(found.pid)}) is running in this clone; waiting for it to end`);
    }
    await Bun.sleep(pauseMs);
  }
}

export function sayingPulls(
  proofs: readonly Proof[],
  pulls: readonly Pick<Pull, "headRefOid" | "number">[],
  say: (line: string) => void,
): (line: string) => void {
  const pullOf = new Map<string, number>();
  let below = 0;
  for (const { commit } of proofs) {
    const pull = pulls[below];
    if (pull !== undefined) pullOf.set(short(commit), pull.number);
    while (pulls[below]?.headRefOid === commit) below += 1;
  }
  return (line) =>
    say(
      line.replace(
        /^(?<part>(?:\d+ of \d+, )?)(?<part2>[0-9a-f]{9})\b/u,
        (named, at: string, sha: string) => {
          const number = pullOf.get(sha);
          return number === undefined ? named : `${at}pr${String(number)} ${sha}`;
        },
      ),
    );
}

export function claimOf(
  root: string,
  target: number,
  mode: { readonly auto: boolean; readonly kind: string; readonly from: number | null },
): Claim {
  const kind = KINDS.indexOf(mode.kind);
  let chain: string[] | null = null;
  return {
    note: `#${String(target)}${mode.auto ? "+" : ""} ${mode.kind}`,
    over: (held) => {
      const [number = "", what = ""] = held.split(" ");
      const theirs = KINDS.indexOf(what);
      if (theirs === -1 || theirs === 2 || theirs > kind || number.endsWith("+")) return false;
      if (chain === null) {
        const open = openPulls(root);
        const named = open.find((pull) => pull.number === target);
        const top = named !== undefined && mode.auto ? (chainAbove(open, named).at(-1) ?? named) : named;
        const pulls = top === undefined ? [] : [...beneath(open, top), top];
        const from = pulls.findIndex((pull) => pull.number === mode.from);
        chain = pulls.slice(Math.max(from, 0)).map((pull) => `#${String(pull.number)}`);
      }
      return chain.includes(number);
    },
  };
}

export function watching(moved: () => Error | null): { signal: AbortSignal; end: () => void } {
  const stop = new AbortController();
  const watch = setInterval(() => {
    try {
      const reason = moved();
      if (reason !== null) stop.abort(reason);
    } catch {
      // Transient GitHub read error; next proof start re-reads chain.
    }
  }, WATCH_MS);
  const halt = (): void =>
    stop.abort(
      new Refusal(
        "interrupted by a signal, which a landing that covers more of the stack also sends (the lock in the Git folder names it, and its passes are this one's); every pass so far is recorded, so landing again starts from there.",
      ),
    );
  runtimeProcess.on("SIGINT", halt).on("SIGTERM", halt);
  return {
    signal: stop.signal,
    end: () => {
      clearInterval(watch);
      runtimeProcess.off("SIGINT", halt).off("SIGTERM", halt);
    },
  };
}

export function whereToProve(
  root: string,
  jobs: number | undefined,
  say: (line: string) => void,
): readonly Place[] | null {
  try {
    const places = checkPlaces(root, jobs);
    if (places[0]?.remote !== undefined) {
      const benched = new Set(
        benchesForRoot(root).flatMap((b) => (b.host === undefined ? [] : [b.host.name])),
      );
      const total = places.reduce(
        (sum, { remote, slots }) => sum + (remote !== undefined && benched.has(remote) ? 0 : slots),
        0,
      );
      if (total > 0) {
        const pooled: readonly Place[] = [
          { remote: "all", slots: Math.min(jobs ?? LAND_ALL_CONCURRENCY, total) },
        ];
        say(`proving on ${namedPlaces(pooled)} at once; ANA_CHECK_HOST=<one> proves at that one.`);
        return pooled;
      }
    }
    return places;
  } catch (error) {
    console.error(
      `land: ${errorMessage(error)}; ANA_CHECK_HOST=here proves on this machine. Nothing was merged.`,
    );
    return null;
  }
}

export const placesOf = (pulls: readonly Pull[]): string =>
  pulls
    .map((pull) => `${String(pull.number)} ${pull.baseRefName} ${pull.headRefOid}`)
    .toSorted()
    .join("\n");

export async function follow(
  root: string,
  target: number | null,
  say: (line: string) => void,
  round: () => Promise<number>,
): Promise<number> {
  const openOrNull = () => {
    try {
      return openPulls(root);
    } catch {
      return null;
    }
  };
  let [ended, waiting] = [false, false];
  const end = (): void => {
    ended = true;
    if (waiting) runtimeProcess.exit(130);
  };
  runtimeProcess.on("SIGINT", end).on("SIGTERM", end);
  for (;;) {
    const before = placesOf(openOrNull() ?? []);
    const code = await round();
    if (ended) return code;
    say("following: landing again once a pull request moves; Ctrl-C ends.");
    waiting = true;
    let open: Pull[] | null = null;
    while (open === null || placesOf(open) === before) {
      await Bun.sleep(WATCH_MS);
      open = openOrNull();
    }
    waiting = false;
    if (target !== null && !open.some((pull) => pull.number === target)) {
      say(`#${String(target)} is no longer open; following ends.`);
      return code;
    }
  }
}
