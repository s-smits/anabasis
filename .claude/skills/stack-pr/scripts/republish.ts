#!/usr/bin/env bun
import { type CommandArgs, CommandFailure, runCommand } from "#skills/main/cli.ts";
import { existsSync, readFileSync, replaceFile, rmSync, withFileLock } from "#src/meta/filesystem.ts";
import { gitMaybe, gitText, repoRoot } from "#src/meta/git.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { join } from "#src/meta/path.ts";
import { sameJsonValue } from "#src/meta/digest.ts";
import { shellQuote } from "#src/sandbox/isolation.ts";
import { short } from "#tools/runtime/gate.ts";
import {
  formerHeadOnGitHub,
  ghOrThrow,
  leasedPush,
  OPEN_PULL_LIMIT,
  openPulls,
  type Pull,
  readPulls,
  restacked,
  stackHolding,
  trunkHead,
  trunkOf,
  Unreplayable,
} from "#tools/runtime/pulls.ts";
import { checkLine, nativePrefix, nativeStacks } from "./stack.ts";

interface Move {
  readonly pull: Pull;
  readonly to: string;
  readonly base: string;
}

interface Consolidation {
  readonly linear?: true;
  readonly trunk: string;
  readonly trunkSha: string;
  readonly moves: readonly Move[];
  readonly absorbed: readonly { readonly pull: Pull; readonly into: number }[];
}

type Verify = "verify" | "no-verify";

const USAGE =
  "republish.ts (--head <pr>=<commit> ... [--absorb <pr>=<into pr>] ... | --onto-main <top> [--append <top>] ... | --link <top> | --resume) [--yes] [--no-verify]";

const named = (pull: Pull): string => `#${String(pull.number)}`;
const holds = (root: string, older: string, newer: string): boolean =>
  gitMaybe(root, "merge-base", "--is-ancestor", older, newer) !== null;

function commitOf(root: string, pull: Pull, given: string): string {
  const sha = gitMaybe(root, "rev-parse", "--verify", `${given}^{commit}`);
  if (sha === null) throw new CommandFailure(`${named(pull)}: ${given} is no commit here; fetch it first`);
  return sha;
}

export function pairs(option: string, given: readonly string[]): Map<number, string> {
  const found = new Map<number, string>();
  for (const pair of given) {
    const match = /^#?(\d+)=(.+)$/u.exec(pair);
    if (match?.[1] === undefined || match[2] === undefined) {
      throw new CommandFailure(`--${option} takes <pr>=<value>, got ${pair}`);
    }
    const number = Number(match[1]);
    if (found.has(number)) throw new CommandFailure(`--${option} names #${match[1]} twice`);
    found.set(number, match[2]);
  }
  return found;
}

export function planConsolidation(
  root: string,
  pulls: readonly Pull[],
  heads: ReadonlyMap<number, string>,
  absorbed: ReadonlyMap<number, number>,
  trunk: string,
): Consolidation {
  const [first = 0] = [...heads.keys(), ...absorbed.keys()];
  const line = stackHolding(pulls, first) ?? [];
  const onStack = (number: number): Pull => {
    const pull = line.find((each) => each.number === number);
    if (pull === undefined) throw new CommandFailure(`#${String(number)} is not on the open stack`);
    return pull;
  };
  for (const number of [...heads.keys(), ...absorbed.keys(), ...absorbed.values()]) onStack(number);
  const gone = line.filter((pull) => absorbed.has(pull.number));
  const kept = [
    ...[...heads.keys()].map(onStack),
    ...line.filter((pull) => !heads.has(pull.number) && !absorbed.has(pull.number)),
  ];
  for (const pull of gone) {
    if (heads.has(pull.number)) throw new CommandFailure(`${named(pull)} is absorbed and given a head`);
    const into = absorbed.get(pull.number) ?? 0;
    if (!heads.has(into)) {
      throw new CommandFailure(
        `${named(pull)} is absorbed into #${String(into)}, which is given no new head`,
      );
    }
  }
  const trunkSha = gitText(root, "rev-parse", "--verify", trunkHead(trunk));
  const moves = kept.map((pull, index): Move => {
    const given = heads.get(pull.number);
    const to = given === undefined ? pull.headRefOid : commitOf(root, pull, given);
    return { pull, to, base: kept[index - 1]?.headRefName ?? trunk };
  });
  const changed =
    moves.some((move) => move.to !== move.pull.headRefOid || move.base !== move.pull.baseRefName) ||
    gone.length > 0;
  if (!changed) throw new CommandFailure("nothing moves: every head is as GitHub shows it");
  for (const [index, move] of moves.entries()) {
    const beneath = moves[index - 1];
    if (beneath === undefined && !holds(root, trunkSha, move.to)) {
      throw new CommandFailure(
        `${named(move.pull)}'s new head ${short(move.to)} does not hold origin/${trunk} at ${short(trunkSha)}: ` +
          `${trunk} moved or was rewritten. Replay the stack with \`git rebase --onto origin/${trunk} <the ${trunk} it ` +
          "was built on> <top>`, then name the new heads",
      );
    }
    if (beneath !== undefined && !holds(root, beneath.to, move.to)) {
      throw new CommandFailure(
        `${named(move.pull)}'s new head ${short(move.to)} does not hold ` +
          `${named(beneath.pull)}'s ${short(beneath.to)}`,
      );
    }
  }
  return {
    trunk,
    trunkSha,
    moves,
    absorbed: gone.map((pull) => ({ pull, into: absorbed.get(pull.number) ?? 0 })),
  };
}

function replay(root: string, line: readonly Pull[], onto: string) {
  try {
    return restacked(root, line, onto, formerHeadOnGitHub(root));
  } catch (error) {
    if (!(error instanceof Unreplayable)) throw error;
    throw new CommandFailure(`${error.message}, then name the new heads with --head`);
  }
}

export function planLine(
  root: string,
  pulls: readonly Pull[],
  trunk: string,
  tops: readonly number[],
  action: "link" | "replay",
): Consolidation {
  const trunkSha = gitText(root, "rev-parse", "--verify", trunkHead(trunk));
  const moves: Move[] = [];
  for (const top of tops) {
    const line = stackHolding(pulls, top);
    if (
      line === undefined ||
      line.at(-1)?.number !== top ||
      ((action === "link" || moves.length > 0) && line[0]?.baseRefName !== trunk)
    ) {
      throw new CommandFailure(`#${String(top)} must top an open stack based on ${trunk}`);
    }
    if (moves.some(({ pull }) => pull.number === top)) throw new CommandFailure("Name each stack once");
    const below = moves.at(-1)?.to ?? trunkSha;
    const rewritten = moves.filter(({ pull, to }) => pull.headRefOid !== to);
    const bottom = line[0];
    if (bottom !== undefined && rewritten.length > 0) {
      const shared = gitText(
        root,
        "merge-base",
        "--all",
        bottom.headRefOid,
        ...rewritten.map(({ pull }) => pull.headRefOid),
      );
      if (shared.split("\n").some((sha) => !holds(root, sha, below))) {
        throw new CommandFailure(
          `${named(bottom)} overlaps rewritten history. Separate its own commits before appending.`,
        );
      }
    }
    const heads = action === "link" ? new Map<number, string>() : replay(root, line, below);
    for (const pull of line) {
      const parent = moves.at(-1);
      const to = heads.get(pull.number) ?? pull.headRefOid;
      const base = parent?.pull.headRefName ?? trunk;
      const under = parent?.to ?? trunkSha;
      if (to === under || (action === "link" && (base !== pull.baseRefName || !holds(root, under, to)))) {
        throw new CommandFailure(`${named(pull)} must extend ${base} before linking`);
      }
      moves.push({ pull, to, base });
    }
  }
  checkLine(
    moves.map(({ pull }) => pull),
    pulls,
  );
  return { linear: true, trunk, trunkSha, moves, absorbed: [] };
}

const recordOf = (root: string): string =>
  join(gitText(root, "rev-parse", "--path-format=absolute", "--git-common-dir"), "ana-republish.json");

export function keptRepublish(root: string): { plan: Consolidation; verify: Verify } | null {
  const record = recordOf(root);
  return existsSync(record) ? parseJsonAs(readFileSync(record, "utf8")) : null;
}

export function pushArgs(
  plan: Consolidation,
  verify: Verify,
  at: ReadonlyMap<string, string> = new Map(),
): string[] {
  const moved = plan.moves.filter(
    (move) => move.to !== (at.get(move.pull.headRefName) ?? move.pull.headRefOid),
  );
  return moved.length === 0 ? [] : leasedPush(moved, verify);
}

function shown(plan: Consolidation): string[] {
  const top = plan.moves.at(-1);
  return [
    `origin/${plan.trunk} at ${short(plan.trunkSha)}`,
    ...plan.moves.map((move) => {
      const head =
        move.to === move.pull.headRefOid
          ? `${short(move.to)} kept`
          : `${short(move.pull.headRefOid)} -> ${short(move.to)}`;
      const base =
        move.base === move.pull.baseRefName ? "" : `  base ${move.pull.baseRefName} -> ${move.base}`;
      return `${named(move.pull)}  ${move.pull.headRefName}  ${head}${base}`;
    }),
    ...plan.absorbed.map(
      ({ pull, into }) => `${named(pull)}  ${pull.headRefName}  closed into #${String(into)}`,
    ),
    ...(top === undefined || top.to === top.pull.headRefOid
      ? []
      : [
          `the top moves: tell whoever builds on ${short(top.pull.headRefOid)} to rebase --onto ${short(top.to)}`,
        ]),
  ];
}

function remoteHeads(root: string, plan: Consolidation, published = false) {
  const refs = plan.moves.map((move) => `refs/heads/${move.pull.headRefName}`);
  const held = new Map(
    gitText(root, "ls-remote", "origin", `refs/heads/${plan.trunk}`, ...refs)
      .split("\n")
      .map((row) => [row.split("\t")[1]?.replace("refs/heads/", "") ?? "", row.split("\t")[0] ?? ""]),
  );
  if (plan.linear === true) {
    if (held.get(plan.trunk) !== plan.trunkSha) throw new CommandFailure(`origin/${plan.trunk} moved`);
    for (const { pull, to } of plan.moves) {
      const sha = held.get(pull.headRefName);
      if (sha !== to && (published || sha !== pull.headRefOid))
        throw new CommandFailure(`${named(pull)} moved or disappeared`);
    }
  }
  return held;
}

function liveLine(
  moves: readonly Move[],
  gh: (args: readonly string[]) => string,
  held?: ReadonlyMap<string, string>,
) {
  const open = readPulls(gh);
  if (open.length >= OPEN_PULL_LIMIT) throw new CommandFailure("The open PR list may be incomplete");
  checkLine(
    moves.map(({ pull }) => pull),
    open,
  );
  const bases: Move[] = [];
  const line = moves.map((move) => {
    const { pull, to, base } = move;
    const current = open.find((item) => item.number === pull.number);
    if (
      current?.headRefName !== pull.headRefName ||
      current.headRefOid !== (held?.get(pull.headRefName) ?? to) ||
      (current.baseRefName !== base && current.baseRefName !== pull.baseRefName)
    ) {
      throw new CommandFailure(`Check the head and base of ${named(pull)} before proceeding`);
    }
    if (current.baseRefName !== base) bases.push(move);
    return current;
  });
  return { bases, ...nativePrefix(line, nativeStacks(gh)) };
}

export function republish(
  root: string,
  plan: Consolidation,
  verify: Verify,
  gh: (args: readonly string[]) => string,
  mode: "publish" | "dry-run" = "publish",
): string[] {
  const record = recordOf(root);
  const save = () => {
    if (mode === "publish" && !existsSync(record))
      replaceFile(record, capturedJsonStringify({ plan, verify }));
  };
  const said: string[] = [];
  const run = (tool: "git" | "gh", args: readonly string[]) => {
    said.push(`${tool} ${args.map(shellQuote).join(" ")}`);
    if (mode === "dry-run") return;
    if (tool === "git") gitText(root, ...args);
    else gh(args);
  };
  const closeAbsorbed = () => {
    for (const { pull, into } of plan.absorbed) {
      const at = short(plan.moves.find((move) => move.pull.number === into)?.to ?? "");
      const note = `Closed when the stack was consolidated: this change is now part of #${String(into)} at ${at}.`;
      run("gh", ["pr", "close", String(pull.number), "--comment", note]);
    }
  };
  const held = remoteHeads(root, plan);
  const push = pushArgs(plan, verify, held);
  if (plan.linear === true) {
    const before = liveLine(plan.moves, gh, held);
    const { bases } = before;
    const changes = bases.length + push.length + before.link.length > 0;
    said.push(`GitHub has ${String(before.members.length)}/${String(plan.moves.length)} linked`);
    if (changes) save();
    for (const { pull, base } of bases) run("gh", ["pr", "edit", String(pull.number), "--base", base]);
    if (push.length > 0) run("git", push);
    if (before.link.length > 0) run("gh", before.link);
    if (mode === "publish") {
      if (changes) {
        const after = liveLine(plan.moves, gh);
        remoteHeads(root, plan, true);
        const shifted = before.boundaries.length > 0 && !sameJsonValue(before.boundaries, after.boundaries);
        if (shifted || after.link.length > 0 || after.bases.length > 0) {
          throw new CommandFailure("GitHub has not confirmed the stack. Check it and run --resume");
        }
        said.push(`Verified ${String(plan.moves.length)} pull requests`);
      }
      rmSync(record, { force: true });
    }
    return said;
  }
  const touched = new Set([...plan.moves, ...plan.absorbed].map(({ pull }) => pull.number));
  const stacks = nativeStacks(gh).filter((stack) =>
    stack.pull_requests.some((pull) => touched.has(pull.number)),
  );
  save();
  for (const stack of stacks) {
    run("gh", ["stack", "unstack", String(stack.number)]);
  }
  if (push.length > 0) {
    for (const { pull } of plan.moves) {
      run("gh", ["pr", "edit", String(pull.number), "--base", plan.trunk]);
    }
    closeAbsorbed();
    run("git", push);
  }
  for (const { pull, base } of plan.moves) run("gh", ["pr", "edit", String(pull.number), "--base", base]);
  if (push.length === 0) closeAbsorbed();
  const survivors = plan.moves.map((move) => String(move.pull.number));
  run("gh", ["stack", "link", ...survivors]);
  if (mode === "publish") rmSync(record, { force: true });
  return said;
}

function publishCommand(root: string, args: CommandArgs) {
  const kept = keptRepublish(root);
  const mode = args.flag("yes") ? "publish" : "dry-run";
  if ((kept !== null) !== args.flag("resume")) {
    throw new CommandFailure(
      kept === null
        ? "no republish was cut short in this clone: nothing to resume"
        : `a republish of ${kept.plan.moves.map((move) => named(move.pull)).join(", ")} was cut short after ` +
            `its first write: run again with --resume to finish it, or move ${recordOf(root)} to the Trash to drop it`,
    );
  }
  if (kept !== null) {
    if (
      args.int("link") !== null ||
      args.int("onto-main") !== null ||
      args.flag("no-verify") ||
      ["head", "absorb", "append"].some((key) => args.list(key).length > 0)
    )
      throw new CommandFailure(USAGE);
    console.log(republish(root, kept.plan, kept.verify, (gh) => ghOrThrow(root, gh), mode).join("\n"));
    return;
  }
  gitText(root, "fetch", "-q", "origin");
  const onto = args.int("onto-main");
  const link = args.int("link");
  const extra = args.list("append").map((value) => {
    if (!/^#?\d+$/u.test(value)) throw new CommandFailure("--append takes a PR number");
    return Number(value.replace("#", ""));
  });
  const top = onto ?? link;
  if (
    (onto === null && extra.length > 0) ||
    (link !== null && onto !== null) ||
    (top !== null && args.list("head").length + args.list("absorb").length > 0)
  )
    throw new CommandFailure(USAGE);
  const pulls = openPulls(root);
  const trunk = trunkOf(root);
  const absorbed = new Map(
    [...pairs("absorb", args.list("absorb"))].map(([pull, into]) => {
      if (!/^#?\d+$/u.test(into)) throw new CommandFailure(`--absorb takes <pr>=<pr>, got ${into}`);
      return [pull, Number(into.replace("#", ""))];
    }),
  );
  const plan =
    top === null
      ? planConsolidation(root, pulls, pairs("head", args.list("head")), absorbed, trunk)
      : planLine(root, pulls, trunk, [top, ...extra], link === null ? "replay" : "link");
  const verify: Verify = args.flag("no-verify") ? "no-verify" : "verify";
  console.log(shown(plan).join("\n"));
  console.log(republish(root, plan, verify, (gh) => ghOrThrow(root, gh), mode).join("\n"));
}

if (import.meta.main) {
  await runCommand(
    {
      name: "republish",
      usage: USAGE,
      options: {
        head: "list",
        absorb: "list",
        "onto-main": "int",
        link: "int",
        append: "list",
        resume: "flag",
        yes: "flag",
        "no-verify": "flag",
      },
    },
    (args) => {
      const root = repoRoot();
      if (args.flag("yes")) withFileLock(`${recordOf(root)}.lock`, () => publishCommand(root, args));
      else publishCommand(root, args);
    },
  );
}
