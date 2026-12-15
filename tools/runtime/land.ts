import { existsSync } from "../../src/meta/filesystem.ts";
import { repoRoot } from "../../src/meta/git.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { runSync } from "../../src/meta/subprocess.ts";
import { plural } from "../../src/meta/text.ts";
import type { Place } from "../runs/host-config.ts";
import { awaitCi, startCi } from "./ci.ts";
import { addedLine, argsOr, changesSource, failedLine, git, gitSays, proveCommits, short } from "./gate.ts";
import type { Proof } from "./gate.ts";
import {
  claimOf,
  follow,
  holdAlone,
  Moved,
  placesOf,
  Refusal,
  sayingPulls,
  watching,
  whereToProve,
} from "./landing.ts";
import {
  api,
  beneath,
  chainAbove,
  doubledLines,
  firstStack,
  form,
  gh,
  latestTop,
  MERGEABLE_CONTEXT,
  openPulls,
  postStatus,
  ranksOf,
  STACK_MEMBERS,
  stackStart,
  statusBoard,
  trunkOf,
} from "./pulls.ts";
import type { Board, Pull, StatusState } from "./pulls.ts";
import { checkReleaseProofs } from "./release-proof.ts";
import { movedFrom, movesOf, pushMoves, Unreplayable } from "./restack.ts";

interface Landing {
  readonly trunk: string;
  readonly trunkSha: string;
  readonly pulls: readonly Pull[];
  readonly top: Pull;
  readonly beside: readonly Pull[];
  readonly open: readonly Pull[];
}

interface Mode {
  readonly kind: "proving" | "sanitizing" | "merging";
  readonly auto: boolean;
  readonly alone: boolean;
  readonly places: readonly Place[];
  readonly tag: string | null;
  readonly proofs: readonly string[];
  readonly waiveProof: string | null;
  readonly from: number | null;
}

const COMMIT_CONTEXT = "ana/commit";
const STACK_CONTEXT = "ana/stack-gate";
const MOVES = 3;
const STACK_POLL_MS = Number(runtimeProcess.env.ANA_CI_POLL_MS) || 2000;
const STACK_WAIT_MS = 10 * 60_000;
export const CATEGORIES = new Set([
  "exam",
  "verdicts",
  "supply",
  "harness",
  "comparison",
  "climb",
  "solve",
  "economy",
  "runs",
  "log",
  "investigation",
  "landing",
  "quality",
  "docs",
]);
const USAGE =
  "usage: bun run land -- [<pull request> | latest] [--auto] [--watch] [--sanitize [--from <pull request>] | --merge [--alone] [--tag vX.Y.Z [--proof <run-or-log>]... [--waive-proof <reason>]]] [--jobs N]";
const TAG = /^v\d+\.\d+\.\d+$/u;

const say = (line: string): void => console.log(`land: ${line}`);
const numbers = (pulls: readonly Pull[]): string => pulls.map((pull) => `#${String(pull.number)}`).join(", ");
const topAbove = (open: readonly Pull[], from: Pull): Pull => chainAbove(open, from).at(-1) ?? from;
const holding = (root: string, landing: Landing, commit: string): number =>
  landing.pulls.findIndex((pull) => gitSays(root, ["merge-base", "--is-ancestor", commit, pull.headRefOid]));

function oldestStack(root: string): number {
  const line = firstStack(openPulls(root));
  if (line.length < 2) throw new Refusal("no stacked pull request is open. Name one to land.");
  return line.at(-1)?.number ?? 0;
}

function readLanding(root: string, target: number, open: readonly Pull[]): Landing {
  const named = open.find((pull) => pull.number === target);
  if (named === undefined) throw new Refusal(`#${String(target)} is not an open pull request.`);
  const pulls = [...beneath(open, named), named];
  const bottom = pulls[0] ?? named;
  const trunk = trunkOf(root);
  if (bottom.baseRefName !== trunk) {
    throw new Refusal(
      `#${String(bottom.number)} (${bottom.headRefName}) is based on ${bottom.baseRefName}, which is neither ${trunk} ` +
        `nor an open pull request's head. Where what it stood on has landed, replay the stack onto it with ` +
        `\`bun .claude/skills/stack-pr/scripts/republish.ts --onto-main ${String(target)} --yes\`; otherwise base ` +
        `it on what it stacks on, and land again.`,
    );
  }
  const trunkSha = git(root, ["ls-remote", "origin", `refs/heads/${trunk}`]).split("\t")[0] ?? "";
  git(root, ["fetch", "-q", "origin", trunkSha, ...pulls.map((pull) => pull.headRefOid)]);
  const beside = open.filter(
    (pull) =>
      pull.baseRefName === trunk &&
      !pulls.includes(pull) &&
      open.some((above) => above.baseRefName === pull.headRefName),
  );
  return { trunk, trunkSha, pulls, top: named, beside, open };
}

function checkLabels(landing: Landing): void {
  const faults = landing.pulls.flatMap((pull) => {
    const ranks = ranksOf(pull);
    const said = [
      ...(ranks.length === 1 ? [] : [ranks.length === 0 ? "no importance label" : ranks.join(" and ")]),
      ...(pull.labels.some(({ name }) => CATEGORIES.has(name)) ? [] : ["no category label"]),
    ];
    return said.length === 0 ? [] : [`#${String(pull.number)} carries ${said.join(", and ")}`];
  });
  if (faults.length > 0) {
    throw new Refusal(
      `${faults.join("; ")}. Give each pull request exactly one of importance:I0 to importance:I3 and ` +
        `at least one of ${[...CATEGORIES].join(", ")} (gh pr edit <number> --add-label <label>), ` +
        `and land again.`,
    );
  }
}

function checkChain(root: string, landing: Landing): void {
  let below = { name: `${landing.trunk}'s head`, sha: landing.trunkSha };
  for (const pull of landing.pulls) {
    if (!gitSays(root, ["merge-base", "--is-ancestor", below.sha, pull.headRefOid])) {
      throw new Refusal(
        `#${String(pull.number)} (${pull.headRefName}) does not contain ${below.name} ${short(below.sha)}; --sanitize or --merge replays it.`,
      );
    }
    below = { name: `#${String(pull.number)}'s head`, sha: pull.headRefOid };
  }
  const repeating = doubledLines(root, landing.open, (pull) => landing.pulls.includes(pull));
  if (repeating.length > 0) throw new Refusal(`${repeating.join(" ")} Land again.`);
}

function stackOf(root: string, pulls: readonly Pull[], unlinked: "link" | "say"): number | null {
  const chain = pulls.map((pull) => String(pull.number));
  const [bottom = ""] = chain;
  const top = chain.at(-1) ?? "";
  for (let linked = false; ; linked = true) {
    const read = gh(root, ["api", api(`stacks?pull_request=${bottom}`), "--jq", STACK_MEMBERS]);
    if (!read.ok) {
      throw new Refusal(`GitHub did not say which stack #${bottom} is in: ${read.err} Land again.`);
    }
    const [stack = "", listed = "", closed = ""] = read.out.split(" ");
    const members = listed === "" ? [] : listed.split(",");
    const linking = ["stack", "link", ...(closed === "" ? [] : closed.split(",")), ...chain];
    const link = `gh ${linking.join(" ")}`;
    if (members.slice(0, members.indexOf(top) + 1).join(",") === chain.join(",")) return Number(stack);
    if (read.out === "" && chain.length === 1) return null;
    if (linked && read.out === "") throw new Refusal(`${link} left them in no stack. Land again.`);
    if (linked || !members.every((member, index) => member === chain[index])) {
      throw new Refusal(
        `GitHub's stack ${stack} holds #${members.join(", #")}, and the chain of bases up to #${top} ` +
          `holds ${numbers(pulls)}. A link never reorders a stack: run gh stack unstack ${stack}, then ${link}, ` +
          `and land again.`,
      );
    }
    if (unlinked === "say") {
      say(`${numbers(pulls)} are not one stack on GitHub; --sanitize or --merge runs ${link}.`);
      return null;
    }
    const made = gh(root, linking);
    if (!made.ok) throw new Refusal(`${link} was refused: ${made.err} Land again.`);
    say(`linked ${numbers(pulls)} into one stack on GitHub: ${link}.`);
  }
}

function linkStacks(root: string, landing: Landing, mode: Mode): void {
  const { pulls, top } = landing;
  const starts: number[] = [];
  for (let end = pulls.length; end > 0; ) {
    end = stackStart(root, pulls.slice(0, end));
    starts.unshift(end);
  }
  const bottoms = starts.map((start) => `#${String(pulls[start]?.number)}`);
  if (starts.length > 1) {
    if (mode.kind === "merging") {
      throw new Refusal(
        `GitHub's stack holding #${String(top.number)} starts at ${bottoms.at(-1) ?? ""}: land the stacks beneath first.`,
      );
    }
    say(`GitHub holds ${numbers(pulls)} as native stacks from ${bottoms.join(", ")}; proving them all.`);
  }
  for (const [index, start] of starts.entries()) {
    stackOf(root, pulls.slice(start, starts[index + 1]), mode.kind === "proving" ? "say" : "link");
  }
}

async function mergeStack(
  root: string,
  landing: Landing,
  stack: number | null,
): Promise<{ readonly ended: "merged" | "refused" | "unsure"; readonly sha: string }> {
  const { top } = landing;
  const path = api(`pulls/${String(top.number)}/merge-async`);
  const fields = String.raw`[.status, .details.uuid // "", .details.sha // "", .details.message // ""] | join("\t")`;
  const name = stack === null ? `#${String(top.number)}` : `stack ${String(stack)}`;
  const merging = form({ merge_method: "merge", merge_action: "direct_merge", sha: top.headRefOid });
  const asked = gh(root, ["api", "-X", "PUT", path, ...merging, "--jq", fields]);
  if (!asked.ok) {
    console.error(`land: GitHub did not merge ${name}: ${asked.err}`);
    return { ended: "refused", sha: "" };
  }
  let [status = "", uuid = "", sha = "", message = ""] = asked.out.split("\t");
  const deadline = Date.now() + STACK_WAIT_MS;
  while (status === "pending" || status === "enqueued") {
    if (status === "enqueued" || uuid === "" || Date.now() >= deadline) {
      const why =
        status === "enqueued"
          ? "went into the merge queue"
          : uuid === ""
            ? "named no merge to read back"
            : `had not ended after ${String(STACK_WAIT_MS / 60_000)} minutes`;
      console.error(
        `land: GitHub's merge of ${name} ${why}, so it is not read as landed. Read ${landing.trunk} and the stack before anything lands.`,
      );
      return { ended: "unsure", sha: "" };
    }
    await Bun.sleep(STACK_POLL_MS);
    const read = gh(root, ["api", `${path}/${uuid}`, "--jq", fields]);
    if (read.ok) [status = "", , sha = "", message = ""] = read.out.split("\t");
  }
  if (status !== "merged") {
    console.error(`land: GitHub did not merge ${name}: its merge ended ${status}: ${message}`);
    return { ended: "refused", sha };
  }
  if (
    sha !== "" &&
    gitSays(root, ["fetch", "-q", "origin", sha]) &&
    gitSays(root, ["diff", "--quiet", sha, top.headRefOid])
  ) {
    say(
      `${numbers(landing.pulls)} merged into ${landing.trunk} as ${name}, at ${short(top.headRefOid)}: ${short(sha)}.`,
    );
    return { ended: "merged", sha };
  }
  console.error(
    `land: ${name} merged into ${landing.trunk} as ${sha === "" ? "a commit GitHub did not name" : short(sha)}, ` +
      `whose tree is not the tree of ${short(top.headRefOid)} that the gate read. Read ${landing.trunk} before anything lands on it.`,
  );
  return { ended: "unsure", sha };
}

function checkCurrent(root: string, target: number, landing: Landing, open: readonly Pull[]): void {
  const again = readLanding(root, target, open);
  if (movedFrom(again.open, landing.pulls) !== -1 || again.trunkSha !== landing.trunkSha) {
    throw new Moved("a pull request's head or the trunk moved while its commits were gated.");
  }
  checkChain(root, again);
}

function checkListed(root: string, target: number, landing: Landing): void {
  const open = openPulls(root);
  if (placesOf(open) !== placesOf(landing.open)) checkCurrent(root, target, landing, open);
}

function restack(root: string, target: number, landing: Landing, mode: Mode): Landing {
  if (mode.kind === "proving") return landing;
  const above = chainAbove(landing.open, landing.top);
  if (above.length > 0) git(root, ["fetch", "-q", "origin", ...above.map((pull) => pull.headRefOid)]);
  let moves: ReturnType<typeof movesOf>;
  try {
    moves = movesOf(root, [...landing.pulls, ...above], landing.trunkSha);
  } catch (error) {
    if (!(error instanceof Unreplayable)) throw error;
    throw new Refusal(`${error.message}, push it, and land again.`);
  }
  if (moves.length === 0) return landing;
  const said = moves.map(
    ({ pull, to }) => `#${String(pull.number)} ${short(pull.headRefOid)} -> ${short(to)}`,
  );
  say(`replaying what moved beneath: ${said.join(", ")}.`);
  const refused = pushMoves(root, moves, say);
  if (refused !== null) throw new Moved(`the restacked heads were not pushed (${refused}).`);
  return readLanding(root, target, openPulls(root));
}

async function merge(root: string, target: number, landing: Landing): Promise<string | null> {
  checkCurrent(root, target, landing, openPulls(root));
  const heads = landing.pulls.map((pull) => pull.headRefOid);
  const stack = stackOf(root, landing.pulls, "link");
  const gated = (sha: string, state: StatusState, description: string): boolean =>
    postStatus(root, sha, { context: STACK_CONTEXT, state, description });
  const revoke = (): void => {
    for (const sha of heads) gated(sha, "pending", "Waiting for bun run land");
  };
  const proved = "every commit passed on its own; the top passed the whole gate here and ci.yml on GitHub";
  if (!heads.every((sha) => gated(sha, "success", proved))) {
    revoke();
    throw new Error(`the ${STACK_CONTEXT} status could not be posted on every head`);
  }
  const { ended, sha } = await mergeStack(root, landing, stack);
  if (ended !== "merged") {
    revoke();
    const open = `${numbers(landing.pulls)} ${landing.pulls.length === 1 ? "is" : "are"} open`;
    if (ended === "refused") console.error(`land: nothing merged; ${open}.`);
    return null;
  }
  let above: readonly Pull[] = [];
  try {
    above = openPulls(root).filter((pull) => pull.baseRefName === landing.top.headRefName);
  } catch (error) {
    say(`could not list the open pull requests (${String(error)}); move any on the top's branch.`);
  }
  for (const { number } of above) {
    const { ok } = gh(root, ["pr", "edit", String(number), "--base", landing.trunk]);
    say(
      `#${String(number)} ${ok ? "is based on" : "could not be moved; run gh pr edit --base"} ${landing.trunk}.`,
    );
  }
  return sha;
}

function release(root: string, mode: Mode, sha: string): number {
  if (mode.tag === null) return 0;
  const args = ["release", "create", mode.tag, "--target", sha, "--title", mode.tag, "--generate-notes"];
  const made = gh(root, args);
  if (made.ok) {
    say(`released ${mode.tag} at ${short(sha)}: ${made.out}`);
    return 0;
  }
  console.error(
    `land: merged, and GitHub refused the release: ${made.err}. Cut it with: gh ${args.join(" ")}`,
  );
  return 1;
}

function recipe(root: string, landing: Landing, commit: string): void {
  const at = short(commit);
  const index = holding(root, landing, commit);
  const holder = landing.pulls[index];
  const name = holder === undefined ? "" : `#${String(holder.number)} (${holder.headRefName})`;
  const above = landing.pulls.slice(index + 1);
  console.error(
    `land: the fix belongs in ${at}, on ${name}, not in a commit on top. In a checkout of its head:`,
  );
  console.error(`land:   git commit --fixup=${at}`);
  console.error(`land:   GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash ${at}~1`);
  if (above.length > 0) {
    console.error(
      `land: then replay ${numbers(above)} on it, bottom-up, and push them together (stack-pr, section 8).`,
    );
  }
  console.error(`land: the commits below ${at} keep their ids and their passes. Land again.`);
}

function checkProofPaths(mode: Mode): void {
  if (mode.kind !== "merging" || mode.tag === null) return;
  const missing = mode.proofs.filter((path) => !existsSync(path));
  if (missing.length > 0) {
    throw new Refusal(`--proof path does not exist: ${missing.join(", ")}.`);
  }
}

function reportReleaseProofs(mode: Mode, headSha: string): void {
  if (mode.kind !== "merging" || mode.tag === null) return;
  const checked = checkReleaseProofs({
    tag: mode.tag,
    headSha,
    proofs: mode.proofs,
    waiveProof: mode.waiveProof,
  });
  for (const line of checked.lines) say(line);
  if (checked.blocking) {
    throw new Refusal(
      `${mode.tag} requires the 4-cell single-campaign release proof bar (pass --proof for each cell, or --waive-proof <reason>).`,
    );
  }
}

async function proveLanding(
  root: string,
  target: number,
  landing: Landing,
  mode: Mode,
  board: Board,
): Promise<boolean> {
  const { top } = landing;
  const lowest = mode.from === null ? 0 : landing.pulls.findIndex(({ number }) => number === mode.from);
  if (lowest < 0) throw new Refusal(`#${String(mode.from)} is not in ${numbers(landing.pulls)}.`);
  const proofs = addedLine(
    root,
    landing.pulls.map((pull) => pull.headRefOid),
    [landing.pulls[lowest - 1]?.headRefOid ?? landing.trunkSha],
    say,
  ).map(
    (commit): Proof => ({
      commit,
      pass: commit === top.headRefOid ? "whole" : changesSource(root, commit) ? "static" : null,
    }),
  );
  say(
    `${numbers(landing.pulls)} onto ${landing.trunk} ${short(landing.trunkSha)}: ${plural(proofs.length, "commit")}.`,
  );
  const reach = mode.kind !== "proving";
  if (reach) board.read(proofs.map(({ commit }) => commit));
  const mergeable = (pull: Pull, state: StatusState, description: string): void =>
    board.post(pull.headRefOid, { context: MERGEABLE_CONTEXT, state, description });
  const at = new Map(proofs.map((proof, index) => [proof.commit, index]));
  const [passed, proving] = [new Set<string>(), new Set<string>()];
  let [settled, green, pending] = [true, lowest === 0 ? 0 : landing.pulls.length, landing.pulls.length];
  const greenUpTo = (): void => {
    const unproved = proofs.findIndex((proof) => !passed.has(proof.commit));
    const upTo = unproved === -1 ? proofs.length : unproved;
    for (let pull = landing.pulls[green]; pull !== undefined; pull = landing.pulls[green]) {
      if ((at.get(pull.headRefOid) ?? upTo) >= upTo) return;
      if (!settled) checkListed(root, target, landing);
      settled = true;
      mergeable(pull, "success", "every commit up to this head passed bun run land");
      green += 1;
    }
  };
  const watch = watching(() => {
    const from = movedFrom(openPulls(root), landing.pulls);
    const pull = landing.pulls[from];
    const active = [...proving].filter((commit) => !passed.has(commit));
    return pull !== undefined && active.some((commit) => holding(root, landing, commit) >= from)
      ? new Moved(`#${String(pull.number)} moved under a commit being proved.`)
      : null;
  });
  const failed = await proveCommits(root, proofs, {
    who: "land",
    places: mode.places,
    stop: watch.signal,
    say: sayingPulls(proofs, landing.pulls.slice(lowest), say),
    mark: (commit, state, description) => {
      if (state === "pending") {
        checkListed(root, target, landing);
        proving.add(commit);
      }
      settled = state === "pending" || (settled && !proving.has(commit));
      if (!reach) return;
      board.post(commit, { context: COMMIT_CONTEXT, state, description });
      const from = state === "pending" ? Math.max(green, holding(root, landing, commit)) : pending;
      for (const pull of landing.pulls.slice(from, pending)) {
        mergeable(pull, "pending", "bun run land is proving it");
      }
      pending = Math.min(pending, from);
      if (state === "success") passed.add(commit);
      greenUpTo();
    },
  }).finally(watch.end);
  if (watch.signal.aborted) throw watch.signal.reason;
  if (failed === null) return true;
  const said = failed.verdict
    ? `fails ${failed.step} on its own`
    : `got no verdict on ${failed.step}: land again`;
  for (const pull of reach ? landing.pulls.slice(holding(root, landing, failed.commit)) : []) {
    mergeable(pull, failed.verdict ? "failure" : "error", `${short(failed.commit)} ${said}`);
  }
  if (failed.verdict) recipe(root, landing, failed.commit);
  console.error(
    `land: ${failedLine(failed)}. Nothing was merged.${failed.verdict ? "" : " Land again."} Log: ${failed.log}`,
  );
  return false;
}

async function landTo(root: string, target: number, mode: Mode, board: Board): Promise<number | "moved"> {
  const read = readLanding(root, target, openPulls(root));
  checkLabels(read);
  const drafts = read.pulls.filter((pull) => pull.isDraft);
  if (mode.kind === "merging" && drafts.length > 0) {
    throw new Refusal(`${numbers(drafts)}: no merge takes a draft (gh pr ready, or a ready top).`);
  }
  const [chain] = read.beside;
  if (mode.kind === "merging" && !mode.alone && chain !== undefined) {
    throw new Refusal(
      `#${String(chain.number)} (${chain.headRefName}) starts another chain on ${read.trunk}, which this merge ` +
        `would leave short of ${read.trunk}'s new head, so that every pull request on it has to be replayed. ` +
        `Put ${numbers(read.pulls)} on that chain's top, land that chain first, or name --alone to merge it anyway.`,
    );
  }
  checkProofPaths(mode);
  const landing = restack(root, target, read, mode);
  checkChain(root, landing);
  const { top } = landing;
  reportReleaseProofs(mode, top.headRefOid);
  linkStacks(root, landing, mode);
  if (mode.kind === "merging") startCi(root, top, say);
  if (!(await proveLanding(root, target, landing, mode, board))) return 1;
  const moved = (): boolean => topAbove(openPulls(root), top).number !== top.number;
  if (mode.auto && moved()) return "moved";
  if (mode.kind !== "merging") {
    const shown =
      mode.kind === "sanitizing" ? `each shows ${COMMIT_CONTEXT} on GitHub` : "--sanitize shows it on GitHub";
    say(`every commit passed; ${shown}. bun run land -- ${String(target)} --merge also merges.`);
    return 0;
  }
  await awaitCi(root, top, say);
  if (mode.auto && moved()) return "moved";
  const sha = await merge(root, target, landing);
  return sha === null ? 1 : release(root, mode, sha);
}

async function landOnce(root: string, first: () => number, mode: Mode): Promise<number> {
  const board = statusBoard(root);
  let alone = (): void => undefined;
  try {
    const tagged =
      mode.tag === null
        ? 2
        : runSync(["git", "ls-remote", "--exit-code", "--tags", "origin", mode.tag], { cwd: root }).exitCode;
    if (tagged === 0) throw new Refusal(`${String(mode.tag)} is already a tag on origin.`);
    if (tagged !== 2) throw new Refusal(`origin could not be asked whether it holds ${String(mode.tag)}.`);
    let target = first();
    alone = await holdAlone(root, say, undefined, claimOf(root, target, mode));
    for (let moves = 0; ; ) {
      if (mode.auto) {
        const open = openPulls(root);
        const wanted = target;
        const from = open.find((pull) => pull.number === wanted);
        if (from !== undefined) target = topAbove(open, from).number;
      }
      const ended = await landTo(root, target, mode, board).catch((error: unknown) => {
        if (!(error instanceof Moved)) throw error;
        if (moves >= MOVES) throw new Refusal(`${error.message} Land again once the stack stays still.`);
        moves += 1;
        say(`${error.message} Landing again on the heads as they stand.`);
        return "again" as const;
      });
      if (ended === "again") continue;
      if (ended !== "moved") return ended;
      say(`a pull request was stacked on #${String(target)} while it landed; landing the new top.`);
    }
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`land: ${error.message} Nothing was merged.`);
    return 1;
  } finally {
    board.settle();
    alone();
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = argsOr(argv, USAGE, {
    merge: { type: "boolean", default: false },
    sanitize: { type: "boolean", default: false },
    auto: { type: "boolean", default: false },
    watch: { type: "boolean", default: false },
    alone: { type: "boolean", default: false },
    jobs: { type: "string" },
    tag: { type: "string" },
    proof: { type: "string", multiple: true },
    "waive-proof": { type: "string" },
    from: { type: "string" },
  });
  if (parsed === null) return 2;
  const { values, positionals } = parsed;
  const latest = positionals[0] === "latest";
  const named = positionals[0] === undefined || latest ? null : Number(positionals[0]);
  const jobs = values.jobs === undefined ? undefined : Number(values.jobs);
  const from = values.from === undefined ? null : Number(values.from);
  const proofs = values.proof ?? [];
  const waiveProof = values["waive-proof"] === undefined ? null : values["waive-proof"].trim();
  if (
    (named !== null && (!Number.isInteger(named) || named <= 0)) ||
    positionals.length > 1 ||
    (jobs !== undefined && (!Number.isInteger(jobs) || jobs <= 0)) ||
    (values.tag !== undefined && (!values.merge || !TAG.test(values.tag))) ||
    (proofs.length > 0 && values.tag === undefined) ||
    proofs.some((path) => path.trim() === "") ||
    (waiveProof !== null && (values.tag === undefined || waiveProof === "")) ||
    (from !== null && (values.merge || !values.sanitize || !Number.isInteger(from) || from <= 0))
  ) {
    console.error(USAGE);
    return 2;
  }
  const root = repoRoot();
  const places = whereToProve(root, jobs, say);
  if (places === null) return 2;
  const mode: Mode = {
    kind: values.merge ? "merging" : values.sanitize ? "sanitizing" : "proving",
    auto: values.auto || named === null,
    alone: values.alone,
    places,
    tag: values.tag ?? null,
    proofs,
    waiveProof,
    from,
  };
  const top = latest ? latestTop(openPulls(root)) : named;
  if (top === 0) {
    console.error("land: no pull request is open. Nothing was merged.");
    return 1;
  }
  const round = (): Promise<number> => landOnce(root, () => top ?? oldestStack(root), mode);
  return values.watch && mode.kind !== "merging" ? follow(root, top, say, round) : round();
}

if (import.meta.main) runtimeProcess.exit(await main(Bun.argv.slice(2)));
