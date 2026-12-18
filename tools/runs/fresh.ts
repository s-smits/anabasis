import { type AntigravityAuthState, antigravityAuthStatus } from "#src/agent/backends/antigravity-auth.ts";
import { type CodexAuthState, codexAuthStatus } from "#src/agent/backends/codex-auth.ts";
import { ANTIGRAVITY, CODEX } from "#src/agent/backends/models.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { gitMaybe, gitText, mainTree } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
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
  freshFleet,
  fullOn,
  noLogin,
  plainOnly,
  readLogins,
  readNotClosed,
  room,
  tokenOf,
} from "./logins.ts";
import { launch } from "./manage.ts";
import { type Live, payerOf, seatFlagsOf } from "./receipt.ts";
import {
  domainOfPack,
  everyRun,
  harnessesOf,
  HERE,
  Misused,
  ownArgs,
  preparedHost,
  publishedAt,
} from "./registry.ts";
import { asked, verbOn } from "./snapshots.ts";

interface FreshHost {
  readonly host: Host | undefined;
  readonly capacity: number;
  readonly load?: number | undefined;
}
interface Occupancy extends FreshHost {
  readonly live: number;
}
type Values = ReturnType<typeof parsed>["values"];
interface Planning extends Pick<Values, "login" | "logins"> {
  readonly named: string | undefined;
  readonly flags: readonly string[];
  readonly read: typeof readLogins;
}
interface Domain {
  readonly pack: string;
  readonly prompt: string;
}
interface Planned extends Domain {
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
const CLI_AUTH = {
  codex: {
    flag: "--codex",
    states: ["ready", "expired", "missing", "invalid"] satisfies readonly CodexAuthState[],
    local: codexAuthStatus,
    label: "Codex login",
    warnLabel: "Codex login",
    fix: (where: string) => `renew it with \`codex\` on ${where} first`,
  },
  antigravity: {
    flag: "--antigravity",
    states: ["ready", "unauthenticated", "missing", "invalid"] satisfies readonly AntigravityAuthState[],
    local: antigravityAuthStatus,
    label: "Antigravity CLI",
    warnLabel: "Antigravity CLI login",
    fix: (where: string) => `install \`agy\` and sign in interactively on ${where} first`,
  },
} as const;
const NAMED = {
  opus: { id: "claude/claude-opus-5-5", effort: "hhmm" },
  sonnet: { id: "claude/claude-sonnet-5-5", effort: "xxhh" },
  gpt: { id: "openai-codex/gpt-6.2-sol", effort: "hhmm" },
  astra: { id: "openai-codex/gpt-6.3-astra", effort: "mmll" },
  agy: { id: "antigravity/gemini-4-neon", effort: "xxhh" },
  gemini: { id: "google/gemini-4-neon", effort: "xxhh" },
  local: { id: "local/inkling-2-mini", effort: "hhhh" },
} as const;
const LEGACY_NAMED: Readonly<Record<string, { readonly id: string; readonly effort: string }>> = {
  "gpt-6.2-astra": { id: "openai-codex/gpt-6.2-astra", effort: "hhmm" },
};
const LEVELS = { l: "low", m: "medium", h: "high", x: "xhigh" } as const;
const SEATS = ["builder", "examiner", "reviewer", "solver"] as const;

function loginPool(wanted: string | undefined): string[] {
  const configured = allowedLogins(runtimeProcess.env);
  if (wanted === undefined) return configured;
  const chosen = wanted.split(",").map((login) => login.trim());
  if (chosen.some((login) => login === "" || !configured.includes(login))) {
    throw new Error("--logins must name allowed logins");
  }
  return chosen;
}

const capacityOf = (host: Host | undefined): number => {
  if (host !== undefined) return host.capacity ?? RUN_CAP;
  const capacity = Number(runtimeProcess.env.ANA_RUN_CAP ?? RUN_CAP);
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error("ANA_RUN_CAP takes a positive integer");
  }
  return capacity;
};

export function leastOccupied(rows: readonly Occupancy[]): Host | undefined {
  const open = rows.filter((row) => row.live < row.capacity);
  const chosen = open.toSorted((a, b) => (a.load ?? Infinity) - (b.load ?? Infinity) || a.live - b.live)[0];
  if (chosen === undefined) throw new Error("no host has room for a fresh campaign");
  return chosen.host;
}

function domainsAt(here: string, commit: string, names: readonly string[]): Domain[] {
  const json = gitMaybe(here, "show", `${commit}:tools/runs/domains.json`);
  if (json === null)
    throw new Error(`no domain catalogue at ${commit.slice(0, 9)}. Use runs launch with --prompt-file`);
  const domains = new Map(Object.entries(parseJsonAs<Record<string, Domain>>(json)));
  return names.map((name) => {
    const domain = domainOfPack(name);
    const entry = domains.get(domain);
    if (
      !entry ||
      !isString(entry.pack) ||
      !isSafePathSegment(entry.pack) ||
      domainOfPack(entry.pack) !== domain ||
      !isString(entry.prompt) ||
      !entry.prompt.trim() ||
      (name !== entry.pack && name !== domain)
    ) {
      throw new Error(
        `no domain ${name} at ${commit.slice(0, 9)}. Choose ${[...domains.keys()].join(", ")} or use runs launch with --prompt-file`,
      );
    }
    return entry;
  });
}

export function takes(host: Host | undefined, pack: string): boolean {
  const reserved = new Set(hostsOf().flatMap((one) => one.packs ?? []));
  const key = reserved.has(pack) ? pack : domainOfPack(pack);
  return host?.packs?.includes(key) ?? !reserved.has(key);
}

async function freshHosts(unavailable: readonly string[]): Promise<FreshHost[]> {
  const known = hostsOf();
  const allowed = runHostPool(runtimeProcess.env.ANA_RUN_HOSTS, known);
  const candidates = [undefined, ...known].filter((host) => {
    const name = host?.name ?? HERE;
    return !unavailable.includes(name) && (allowed === null || allowed.has(name));
  });
  const { order } = await minuteLoads(candidates, LOAD_WAIT_MS);
  return candidates.map((host) => ({
    host,
    capacity: capacityOf(host),
    load: order.find((each) => each.host === host)?.share,
  }));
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
  counted?: Awaited<ReturnType<typeof freshFleet>>,
  choices?: readonly FreshHost[],
  login?: string,
): Promise<Host | undefined> {
  const { live: fleet, unavailable } = counted ?? (await freshFleet());
  return leastOccupied(
    (choices ?? (await freshHosts(unavailable))).map((choice) => {
      const name = choice.host?.name ?? HERE;
      const open = takes(choice.host, pack) && fullOn(runtimeProcess.env, login, name, fleet) === null;
      return {
        ...choice,
        capacity: open ? choice.capacity : 0,
        live: fleet.filter((run) => run.host === name).length,
      };
    }),
  );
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
  return leastOccupied([
    { host, capacity: capacityOf(host), live: fleet.filter((run) => run.host === where).length },
  ]);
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
      "external-web-search": { type: "boolean", default: false },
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

export function modelOf(model: string): { id: string; effort: string; label: string } {
  const named = Object.entries(NAMED).find(([one]) => one === model);
  if (named !== undefined) {
    if (named[0] !== "local") return { ...named[1], label: named[0] };
    loadLocalEnv();
    const cluster = localClusterForRoot(runtimeProcess.cwd());
    const id = cluster?.model === undefined ? named[1].id : `local/${cluster.model}`;
    modelNamed(id);
    return { id, effort: named[1].effort, label: named[0] };
  }
  const legacy = Object.entries(LEGACY_NAMED).find(([one]) => one === model);
  if (legacy !== undefined) return { ...legacy[1], label: legacy[0] };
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
  if (more.some((arg) => /^--(?:prompt|prompt-file|project)(?:=|$)/u.test(arg))) {
    throw new Error("fresh sets the prompt and project from the domain. Use runs launch for custom inputs");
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
  const commit = values.at === "HEAD" ? gitText(here, "rev-parse", "HEAD") : publishedAt(here, values.at);
  const packs = domainsAt(here, commit, positionals);
  const planned = await plan(packs, { ...values, named, flags: [...seated, ...more], read });
  if (needs.codex || needs.antigravity) {
    const hosts = new Map(planned.map(({ host }) => [host?.name ?? HERE, host] as const));
    let ready = true;
    for (const host of hosts.values()) {
      if (needs.codex) ready = (await cliAuthCarried("codex", host)) && ready;
      if (needs.antigravity) ready = (await cliAuthCarried("antigravity", host)) && ready;
    }
    if (!ready) return;
  }
  if (planned.length > 1 && !(await announced(planned, values.yes))) return;
  if (values.at === "HEAD") publishedAt(here, commit);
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

async function plan(packs: readonly Domain[], o: Planning): Promise<Planned[]> {
  const counted = await freshFleet(o.named);
  const fleet = counted.live;
  const allowed = loginPool(o.logins);
  let readings: ReturnType<typeof readLogins> | undefined;
  const once: typeof readLogins = (wanted, env) => (readings ??= o.read(wanted, env));
  const choices = o.named === undefined ? await freshHosts(counted.unavailable) : [];
  const planned: Planned[] = [];
  for (const [index, { pack, prompt }] of packs.entries()) {
    const login =
      o.login !== undefined || billsLogin([], o.flags)
        ? await freshLogin(o.login, fleet, once, allowed)
        : undefined;
    const payer = payerOf(login, o.flags);
    const host =
      o.named === undefined
        ? await placeFresh(pack, counted, choices, payer)
        : freshHost(pack, fleet, o.named, payer);
    planned.push({ pack, prompt, host, login });
    fleet.push({ name: `planned-${String(index)}`, host: host?.name ?? HERE, login: payer ?? null });
  }
  return planned;
}

async function carried(host: Host, login: string): Promise<boolean> {
  if (await loginPresent(host, login)) return true;
  console.error(`login ${login} must be carried to ${host.name} first`);
  runtimeProcess.exitCode = 1;
  return false;
}

async function cliAuthCarried(kind: keyof typeof CLI_AUTH, host: Host | undefined): Promise<boolean> {
  const spec = CLI_AUTH[kind];
  let status: string;
  if (host === undefined) {
    status = spec.local();
  } else {
    const [result] = await asked(["active", "--here", spec.flag], [host]);
    const answer = result?.lines?.join("\n").trim() ?? "";
    status = spec.states.find((state) => answer === `"${state}"`) ?? "unknown";
  }
  if (status === "ready") return true;
  if (status === "unknown") {
    console.error(
      `warning: could not verify ${spec.warnLabel} on ${host?.name ?? HERE} (no recognised answer); continuing`,
    );
    return true;
  }
  const where = host === undefined ? "this host" : host.name;
  console.error(`${spec.label} on ${where} is ${status}: ${spec.fix(where)}`);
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

const campaignOptions = (start: Start) =>
  (["ablation", "external-web-search"] as const).flatMap((name) => (start[name] ? [`--${name}`] : []));

async function startPlanned({ pack, prompt, host, login }: Planned, start: Start): Promise<void> {
  if (host === undefined) return await startFresh({ pack, prompt }, login, start);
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
    ...campaignOptions(start),
    "--yes",
    "--",
    ...start.more,
  ]);
}

async function startFresh({ pack, prompt }: Domain, login: string | undefined, start: Start): Promise<void> {
  const here = runtimeProcess.cwd();
  const beside = dirname(mainTree(here));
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
    "--budget",
    start.budget,
    "--handover",
    harnessesOf(here, name),
    ...campaignOptions(start),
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
    await launch([
      name,
      ...(login === undefined ? [] : ["--login", login]),
      "--yes",
      "--",
      "--prompt",
      prompt,
      ...flags,
    ]);
  } catch (error) {
    runtimeProcess.chdir(here);
    if (!existsSync(join(tree, ".ana", "d2", name))) gitMaybe(here, "worktree", "remove", tree);
    throw error;
  }
}
