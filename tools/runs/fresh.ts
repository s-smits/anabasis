import { antigravityAuthStatus } from "#src/agent/backends/antigravity-auth.ts";
import type { AntigravityAuthState } from "#src/agent/backends/antigravity-auth.ts";
import { codexAuthStatus } from "#src/agent/backends/codex-auth.ts";
import type { CodexAuthState } from "#src/agent/backends/codex-auth.ts";
import { ANTIGRAVITY, CODEX } from "#src/agent/backends/models.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { gitMaybe, gitText, mainTree } from "#src/meta/git.ts";
import { dirname, join } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { modelNamed } from "../campaign/campaign.ts";
import { hostNamed, hostsOf, localClusterForRoot, ownName, rawLocalForRoot, RUN_CAP } from "./host-config.ts";
import type { Host } from "./host-config.ts";
import { minuteLoads } from "./load.ts";
import {
  allowedLogins,
  atCap,
  billsLogin,
  fullOn,
  liveEverywhere,
  noLogin,
  plainOnly,
  readLogins,
  readNotClosed,
  room,
  tokenOf,
} from "./logins.ts";
import { launch } from "./manage.ts";
import { payerOf, seatFlagsOf } from "./receipt.ts";
import type { Live } from "./receipt.ts";
import { everyRun, harnessesOf, HERE, Misused, ownArgs, preparedHost, publishedAt } from "./registry.ts";
import { asked, localCatalogue, remoteRuns, verbOn } from "./snapshots.ts";

interface Occupancy {
  readonly host: Host | undefined;
  readonly live: number;
  readonly capacity: number;
  readonly familiar?: boolean;
  readonly sameLogin?: number;
  readonly load?: number | undefined;
}
interface FreshHost {
  readonly host: Host | undefined;
  readonly capacity: number;
  readonly projects: readonly (string | null)[];
  readonly load?: number | undefined;
}
type Values = ReturnType<typeof parsed>["values"];
interface Planning extends Pick<Values, "login" | "logins"> {
  readonly named: string | undefined;
  readonly flags: readonly string[];
  readonly read: typeof readLogins;
}
interface Planned {
  readonly pack: string;
  readonly host: Host | undefined;
  readonly login: string | undefined;
}
interface Start extends Values {
  readonly label: string;
  readonly seated: readonly string[];
  readonly more: readonly string[];
  readonly commit: string;
}

const LOAD_WAIT_MS = 5000;
const CODEX_STATES: readonly CodexAuthState[] = ["ready", "expired", "missing", "invalid"];
const ANTIGRAVITY_STATES: readonly AntigravityAuthState[] = [
  "ready",
  "unauthenticated",
  "missing",
  "invalid",
];
const NAMED = {
  opus: { id: "claude/claude-opus-5-5", effort: "hhmm" },
  sonnet: { id: "claude/claude-sonnet-5-5", effort: "xxhh" },
  gpt: { id: "openai-codex/gpt-6.2-sol", effort: "xxhh" },
  agy: { id: "antigravity/gemini-4-neon", effort: "xxhh" },
  gemini: { id: "google/gemini-4-neon", effort: "xxhh" },
  local: { id: "local/inkling-2-mini", effort: "hhhh" },
} as const;
const LEVELS = { l: "low", m: "medium", h: "high", x: "xhigh" } as const;
const SEATS = ["builder", "examiner", "reviewer", "solver"] as const;

const busyness = ({ load = 0, live }: Occupancy): number => (live === 0 ? load / 2 : load);

function loginPool(wanted: string | undefined): string[] {
  const configured = allowedLogins(runtimeProcess.env);
  if (wanted === undefined) return configured;
  const chosen = wanted.split(",").map((login) => login.trim());
  if (chosen.some((login) => login === "" || !configured.includes(login))) {
    throw new Error("--logins must name allowed logins");
  }
  return chosen;
}

const capacityOf = (value: string | undefined): number => {
  const capacity = Number(value ?? RUN_CAP);
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error("ANA_RUN_CAP takes a positive integer");
  }
  return capacity;
};

export function leastOccupied(rows: readonly Occupancy[]): Host | undefined {
  const open = rows.filter((row) => row.live < row.capacity);
  const loaded = open.every((row) => row.load !== undefined);
  const chosen = open.toSorted(
    (a, b) =>
      (a.sameLogin ?? 0) - (b.sameLogin ?? 0) ||
      (loaded ? busyness(a) - busyness(b) : 0) ||
      Number(b.familiar ?? false) - Number(a.familiar ?? false) ||
      a.live - b.live,
  )[0];
  if (chosen === undefined) throw new Error("no host has room for a fresh campaign");
  return chosen.host;
}

export const takes = (host: Host | undefined, pack: string): boolean =>
  host?.packs?.includes(pack) ?? !hostsOf().some((one) => one.packs?.includes(pack) === true);

async function freshHosts(): Promise<FreshHost[]> {
  const known = hostsOf();
  const [answers, { order }] = await Promise.all([
    asked(["catalogue"]),
    minuteLoads([undefined, ...known], LOAD_WAIT_MS),
  ]);
  if (answers.length !== known.length) throw new Error("the host list changed during placement");
  const loadOf = (host: Host | undefined) => order.find((each) => each.host === host)?.share;
  return [
    {
      host: undefined,
      capacity: capacityOf(runtimeProcess.env.ANA_RUN_CAP),
      projects: localCatalogue().map((run) => run.project),
      load: loadOf(undefined),
    },
    ...answers.map(({ host, lines }) => ({
      host,
      capacity: host.capacity ?? RUN_CAP,
      projects: remoteRuns(lines, host).map((run) => run.project),
      load: loadOf(known.find((each) => each.name === host.name)),
    })),
  ];
}

function runHostPool(value: string | undefined, known: readonly Host[]): ReadonlySet<string> | null {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === "" || trimmed === "all") return null;
  const valid = new Set([HERE, ...known.map((host) => host.name)]);
  const chosen = trimmed.split(",").map((name) => name.trim());
  if (chosen.some((name) => name === "" || !valid.has(name))) {
    throw new Error(`ANA_RUN_HOSTS takes "all" or configured host names (${[...valid].join(", ")})`);
  }
  return new Set(chosen);
}

export async function placeFresh(
  pack: string,
  counted?: readonly Live[],
  choices?: readonly FreshHost[],
  login?: string,
): Promise<Host | undefined> {
  const allowed = runHostPool(runtimeProcess.env.ANA_RUN_HOSTS, hostsOf());
  const fleet = counted ?? (await freshFleet());
  return leastOccupied(
    (choices ?? (await freshHosts())).map((choice) => {
      const name = choice.host?.name ?? HERE;
      const there = fleet.filter((run) => run.host === name);
      const open =
        (allowed === null || allowed.has(name)) &&
        takes(choice.host, pack) &&
        fullOn(runtimeProcess.env, login, name, fleet) === null;
      return {
        host: choice.host,
        capacity: open ? choice.capacity : 0,
        live: there.length,
        familiar: choice.projects.includes(`${pack}-fresh`),
        sameLogin: login === undefined ? 0 : there.filter((run) => run.login === login).length,
        load: choice.load,
      };
    }),
  );
}

async function freshFleet(): Promise<Live[]> {
  const { live, unasked } = await liveEverywhere();
  if (unasked.length > 0) {
    throw new Error(`cannot place a campaign without its live count: ${unasked.join(", ")}`);
  }
  return live;
}

export async function freshLogin(
  requested: string | undefined,
  live: readonly Live[],
  read: typeof readLogins = readNotClosed,
  allowed = allowedLogins(runtimeProcess.env),
): Promise<string | undefined> {
  const { env } = runtimeProcess;
  if (requested === undefined && allowed.length === 0 && plainOnly(env)) return undefined;
  const full = atCap(env, allowed, live);
  if (requested !== undefined) {
    if (atCap(env, [requested], live).size > 0) {
      throw new Error(`login ${requested} is at its live-run cap across the fleet`);
    }
    const [reading] = tokenOf(env, requested) === undefined ? [] : await read([requested], env);
    if (reading !== undefined && "error" in reading && /messages HTTP 40[13]/u.test(reading.error)) {
      throw new Error(`login ${requested} is refused by the provider: ${reading.error}`);
    }
    return requested;
  }
  const chosen = room(
    await read(
      allowed.filter((l) => !full.has(l)),
      env,
    ),
    allowed,
    full,
  )[0];
  if (chosen === undefined) {
    throw new Error(noLogin(env, allowed) ?? "no allowed login has room for a fresh campaign");
  }
  return chosen;
}

export async function loginPresent(host: Host, login: string): Promise<boolean> {
  const [result] = await asked(["active", "--here", "--login", login], [host]);
  if (result?.lines === null || result === undefined) {
    throw new Error(`${host.name}: cannot check login presence`);
  }
  const answer = result.lines.join("\n");
  if (answer !== "true" && answer !== "false") throw new Error(`${host.name}: invalid login presence answer`);
  return answer === "true";
}

async function codexPresent(host: Host): Promise<CodexAuthState | "unknown"> {
  const [result] = await asked(["active", "--here", "--codex"], [host]);
  const answer = result?.lines?.join("\n").trim() ?? "";
  return CODEX_STATES.find((state) => answer === `"${state}"`) ?? "unknown";
}

async function antigravityPresent(host: Host): Promise<AntigravityAuthState | "unknown"> {
  const [result] = await asked(["active", "--here", "--antigravity"], [host]);
  const answer = result?.lines?.join("\n").trim() ?? "";
  return ANTIGRAVITY_STATES.find((state) => answer === `"${state}"`) ?? "unknown";
}

export function freshHost(
  pack: string,
  fleet: readonly Live[],
  named: string,
  payer: string | undefined,
): Host | undefined {
  const host = named === "here" ? undefined : hostNamed(named);
  const where = host?.name ?? "here";
  const refused = takes(host, pack)
    ? fullOn(runtimeProcess.env, payer, where, fleet)
    : `${where} does not take ${pack}, by the packs ANA_HOSTS reserves`;
  if (refused !== null) throw new Error(refused);
  return host;
}

function parsed(own: readonly string[]) {
  return parseArgs({
    args: [...own],
    allowPositionals: true,
    options: {
      model: { type: "string", default: "opus" },
      effort: { type: "string" },
      login: { type: "string" },
      logins: { type: "string" },
      budget: { type: "string", default: "800" },
      at: { type: "string", default: "HEAD" },
      as: { type: "string" },
      host: { type: "string" },
      placed: { type: "boolean", default: false },
      ablation: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
    },
  });
}

function loadLocalEnv(): void {
  const raw = rawLocalForRoot(runtimeProcess.cwd());
  if (raw !== undefined && (runtimeProcess.env.ANA_LOCAL ?? "").trim() === "") {
    runtimeProcess.env.ANA_LOCAL = raw;
  }
}

function modelOf(model: string): { id: string; effort: string; label: string } {
  const named = Object.entries(NAMED).find(([one]) => one === model);
  if (named !== undefined) {
    if (named[0] !== "local") return { ...named[1], label: named[0] };
    loadLocalEnv();
    const cluster = localClusterForRoot(runtimeProcess.cwd());
    const id = cluster?.model === undefined ? named[1].id : `local/${cluster.model}`;
    modelNamed(id);
    return { id, effort: named[1].effort, label: named[0] };
  }
  if (!model.includes("/")) {
    throw new Error(`--model takes ${Object.keys(NAMED).join("|")} or a served model's <provider>/<id>`);
  }
  if (model.startsWith("local/")) loadLocalEnv();
  modelNamed(model);
  return { id: model, effort: "hhhh", label: model.split("/").at(-1) ?? model };
}

export function seats(model: string, effort: string | undefined): { label: string; seated: string[] } {
  const names = model.split(",");
  if (names.length !== 1 && names.length !== SEATS.length) {
    throw new Error("--model takes one model, or four comma-separated: Builder, Examiner, Referee, solver");
  }
  const models = SEATS.map((_, seat) => modelOf(names[names.length === 1 ? 0 : seat] ?? ""));
  const letters = effort ?? models.map((one, seat) => one.effort[seat]).join("");
  const levels = letters.split("").map((l) => Object.entries(LEVELS).find(([one]) => one === l)?.[1]);
  if (levels.length !== SEATS.length || levels.includes(undefined)) {
    throw new Error("--effort takes four of lmhx, for the Builder, the Examiner, the Referee and the solver");
  }
  return {
    label: models.at(-1)?.label ?? model,
    seated: SEATS.flatMap((name, seat) => [
      `--${name}`,
      models[seat]?.id ?? "",
      `--${name}-effort`,
      levels[seat] ?? "",
    ]),
  };
}

function preflightSeats(
  seated: readonly string[],
  more: readonly string[],
): { readonly codex: boolean; readonly antigravity: boolean } {
  if (more.includes("--admit-judge") || more.includes("--no-admit-judge")) {
    throw new Error(
      "--admit-judge was removed: the Examiner chooses dynamically during d-1, and unattended openings with a first-party reviewer auto-admit judged items",
    );
  }
  const models = Object.values(seatFlagsOf([...seated, ...more]));
  return {
    codex: models.some((m) => m?.startsWith(`${CODEX}/`) === true),
    antigravity: models.some((m) => m?.startsWith(`${ANTIGRAVITY}/`) === true),
  };
}

export async function fresh(args: readonly string[], read: typeof readLogins = readLogins): Promise<void> {
  const own = ownArgs(args);
  const more = args.slice(own.length + 1);
  const { values, positionals } = parsed(own);
  if (positionals.length === 0) throw new Misused();
  if (
    positionals.some((name) => !isSafePathSegment(name)) ||
    (values.as !== undefined && !isSafePathSegment(values.as))
  ) {
    throw new Error("a pack and suffix each take a safe path segment");
  }
  const here = runtimeProcess.cwd();
  const { label, seated } = seats(values.model, values.effort);
  const needs = preflightSeats(seated, more);
  if (positionals.length > 1 && values.host !== undefined) {
    throw new Error("a batch chooses its hosts automatically");
  }
  if (values.host !== undefined && values.host !== HERE) hostNamed(values.host);
  const named = values.placed ? HERE : values.host;
  const planned = await plan(positionals, { ...values, named, flags: [...seated, ...more], read });
  if (needs.codex || needs.antigravity) {
    const hosts = new Map(planned.map(({ host }) => [host?.name ?? HERE, host] as const));
    let ready = true;
    for (const host of hosts.values()) {
      if (needs.codex) ready = (await codexCarried(host)) && ready;
      if (needs.antigravity) ready = (await antigravityCarried(host)) && ready;
    }
    if (!ready) return;
  }
  if (planned.length > 1 && !(await announced(planned, values.yes))) return;
  const commit = publishedAt(here, values.at);
  for (const item of planned) {
    try {
      await startPlanned(item, { ...values, label, seated, more, commit });
    } finally {
      runtimeProcess.chdir(here);
    }
    if (planned.length > 1 && Number(runtimeProcess.exitCode) > 0) {
      throw new Error(`${item.pack} did not launch; remaining packs were not started`);
    }
  }
}

async function plan(packs: readonly string[], o: Planning): Promise<Planned[]> {
  const fleet = [...(await freshFleet())];
  const allowed = loginPool(o.logins);
  let readings: ReturnType<typeof readLogins> | undefined;
  const once: typeof readLogins = (wanted, env) => (readings ??= o.read(wanted, env));
  let choices = o.named === undefined ? await freshHosts() : [];
  const planned: Planned[] = [];
  for (const [index, pack] of packs.entries()) {
    const login =
      o.login !== undefined || billsLogin([], o.flags)
        ? await freshLogin(o.login, fleet, once, allowed)
        : undefined;
    const payer = payerOf(login, o.flags);
    const host =
      o.named === undefined
        ? await placeFresh(pack, fleet, choices, payer)
        : freshHost(pack, fleet, o.named, payer);
    planned.push({ pack, host, login });
    fleet.push({ name: `planned-${String(index)}`, host: host?.name ?? HERE, login: payer ?? null });
    choices = choices.map((choice) =>
      choice.host === host ? { ...choice, projects: [...choice.projects, `${pack}-fresh`] } : choice,
    );
  }
  return planned;
}

async function carried(host: Host, login: string): Promise<boolean> {
  if (await loginPresent(host, login)) return true;
  console.error(`login ${login} must be carried to ${host.name} first`);
  runtimeProcess.exitCode = 1;
  return false;
}

async function codexCarried(host: Host | undefined): Promise<boolean> {
  const status = host === undefined ? codexAuthStatus() : await codexPresent(host);
  if (status === "ready") return true;
  if (status === "unknown") {
    console.error(
      `warning: could not verify Codex login on ${host?.name ?? HERE} (no recognised answer); continuing`,
    );
    return true;
  }
  const where = host === undefined ? "this host" : host.name;
  console.error(`Codex login on ${where} is ${status}: renew it with \`codex\` on ${where} first`);
  runtimeProcess.exitCode = 1;
  return false;
}

async function antigravityCarried(host: Host | undefined): Promise<boolean> {
  const status = host === undefined ? antigravityAuthStatus() : await antigravityPresent(host);
  if (status === "ready") return true;
  if (status === "unknown") {
    console.error(
      `warning: could not verify Antigravity CLI login on ${host?.name ?? HERE} (no recognised answer); continuing`,
    );
    return true;
  }
  const where = host === undefined ? "this host" : host.name;
  console.error(
    `Antigravity CLI on ${where} is ${status}: install \`agy\` and sign in interactively on ${where} first`,
  );
  runtimeProcess.exitCode = 1;
  return false;
}

async function announced(planned: readonly Planned[], yes: boolean): Promise<boolean> {
  console.log("fresh batch plan");
  for (const [index, { pack, host, login }] of planned.entries()) {
    console.log(
      `${String(index + 1)}. ${pack} -> ${host?.name ?? HERE}${login === undefined ? "" : `; login ${login}`}`,
    );
  }
  const pairs = new Map(
    planned.flatMap(({ host, login }) =>
      host === undefined || login === undefined ? [] : [[`${host.name}:${login}`, { host, login }] as const],
    ),
  );
  let present = true;
  for (const { host, login } of pairs.values()) present = (await carried(host, login)) && present;
  if (!present) return false;
  if (!yes) console.log("nothing is launched without --yes");
  return yes;
}

async function startPlanned({ pack, host, login }: Planned, start: Start): Promise<void> {
  if (host === undefined) return await startFresh(pack, login, start);
  console.log(
    `${host.name}: prepare a detached controller at ${start.commit.slice(0, 9)}, then fresh ${pack}`,
  );
  if (!start.yes) return console.log("nothing is launched without --yes");
  if (login !== undefined && !(await carried(host, login))) return;
  runtimeProcess.exitCode = await verbOn(await preparedHost(host, start.commit), [
    "fresh",
    pack,
    "--at",
    start.commit,
    "--model",
    start.model,
    "--budget",
    start.budget,
    "--as",
    start.as === undefined ? host.name : `${start.as}-${host.name}`,
    "--placed",
    ...(start.effort === undefined ? [] : ["--effort", start.effort]),
    ...(login === undefined ? [] : ["--login", login]),
    ...(start.ablation ? ["--ablation"] : []),
    "--yes",
    "--",
    ...start.more,
  ]);
}

async function startFresh(pack: string, login: string | undefined, start: Start): Promise<void> {
  const here = runtimeProcess.cwd();
  const beside = dirname(mainTree(here));
  const prompt = join(
    runtimeProcess.env.ANA_PROMPTS ?? join(beside, "anabasis-prompts"),
    `${pack}-prompt.txt`,
  );
  if (!existsSync(prompt)) throw new Error(`no ${prompt}: a pack's prompt is the operator's to write there`);
  const held = new Set(everyRun().map((run) => run.name));
  const suffix = start.placed
    ? start.as
    : [start.as, ownName()].filter((part) => part !== undefined).join("-");
  const base = [pack, "fresh", start.label, ...(suffix === undefined ? [] : [suffix])].join("-");
  const nameOf = (n: number): string => (n === 1 ? base : `${base}-r${String(n)}`);
  let n = 1;
  while (held.has(nameOf(n)) || existsSync(join(beside, `anabasis-${nameOf(n)}`))) n += 1;
  const name = nameOf(n);
  if (!isSafePathSegment(name)) throw new Error("the campaign name exceeds the path-segment limit");
  const tree = join(beside, `anabasis-${name}`);
  const flags = [
    "--project",
    `${pack}-fresh`,
    "--prompt-file",
    prompt,
    "--budget",
    start.budget,
    "--handover",
    harnessesOf(here, name),
    ...(start.ablation ? ["--ablation"] : []),
    ...start.seated,
    ...start.more,
  ];
  if (!start.yes) {
    console.log(
      `would make ${tree} at ${start.commit.slice(0, 9)} and launch ${name} on ${flags.join(" ")}; nothing is done without --yes`,
    );
    return;
  }
  gitText(here, "worktree", "add", "-q", "--detach", tree, start.commit);
  runtimeProcess.chdir(tree);
  try {
    await launch([name, ...(login === undefined ? [] : ["--login", login]), "--yes", "--", ...flags]);
  } catch (error) {
    runtimeProcess.chdir(here);
    if (!existsSync(join(tree, ".ana", "d2", name))) gitMaybe(here, "worktree", "remove", tree);
    throw error;
  }
}
