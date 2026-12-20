import { antigravityAuthStatus } from "#src/agent/backends/antigravity-auth.ts";
import { codexAuthStatus } from "#src/agent/backends/codex-auth.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  isNumber,
  isString,
  numberOf,
  textOf,
} from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess, warn } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runSync, zeroExitText } from "#src/meta/subprocess.ts";
import { hasText, textOr } from "#src/meta/text.ts";
import { type Bench, benchesOf, type Host, shellOn, shellPath } from "./host-config.ts";
import { ANTIGRAVITY, CODEX, countedAgainst, type Live, liveHere, liveOf, seatFlagsOf } from "./receipt.ts";
import { archived, HERE, isCampaign, remember } from "./registry.ts";
import { asked } from "./snapshots.ts";

interface Window {
  readonly pct: number | null;
  readonly resetsAt: string | null;
  readonly status?: string;
}
interface Read {
  readonly via: "oauth-usage" | "ratelimit-headers";
  readonly fiveHour: Window | null;
  readonly sevenDay: Window;
  readonly notes: readonly string[];
}
export type Reading = { readonly login: string; readonly plain: boolean } & (
  | Read
  | { readonly error: string }
);
export type Env = Readonly<Record<string, string | undefined>>;
type Closures = Readonly<Record<string, { readonly at: number; readonly until: number }>>;

export const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
export const NUMBERED = new RegExp(`^${TOKEN}(\\d+)$`, "u");
const PLAIN = "";
const BASE = "https://api.anthropic.com";
const BETA = "oauth-2025-04-20";
const TIMEOUT_MS = 30_000;
const VERSION_MS = 5000;
const FIVE_HOURS = 5 * 60;
const RUN_FIVE_HOUR = 15;
const CLOSED_CACHE_MS = 45 * MINUTE_MS;
const NOTED = [
  ["seven_day_opus", "opus"],
  ["seven_day_sonnet", "sonnet"],
  ["seven_day_oauth_apps", "oauth apps"],
  ["seven_day_routines", "routines"],
] as const;
const SUBS: Readonly<Record<"claude" | "codex" | "antigravity", Readonly<Record<string, string>>>> = {
  claude: { max: "1", ultra: "2" },
  codex: { pro100: "2", pro200: "4" },
  antigravity: { pro: "1", ultra: "2" },
};
const HOST_PAYERS: ReadonlySet<string> = new Set([CODEX, ANTIGRAVITY]);
const FLAG = { type: "boolean", default: false } as const;
const LOGIN_KEYS: ReadonlySet<string> = new Set(["sub", "runs", "account"]);
const DOC_KEYS: ReadonlySet<string> = new Set(["active", "inactive"]);
interface LoginEntry {
  readonly sub: string | null;
  readonly runs: number | null;
  readonly account: string | null;
  readonly on: boolean;
}
const loginId = (k: string): string | null => {
  const trimmed = k.trim();
  const low = trimmed.toLowerCase();
  return /^(?:claude)?(\d+)$/iu.exec(trimmed)?.[1] ?? (HOST_PAYERS.has(low) ? low : null);
};

function parseLoginGroup(raw: JsonValue | undefined, on: boolean): (readonly [string, LoginEntry])[] | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const rows: (readonly [string, LoginEntry])[] = [];
  for (const [k, item] of Object.entries(rec)) {
    const e = asRecord(item);
    const badRuns = e?.runs !== undefined && (!isNumber(e.runs) || !Number.isInteger(e.runs) || e.runs < 0);
    if (
      e === null ||
      Object.keys(e).some((field) => !LOGIN_KEYS.has(field)) ||
      [e.sub, e.account].some((v) => v !== undefined && !isString(v)) ||
      badRuns
    )
      return null;
    rows.push([k, { sub: asString(e.sub), runs: asNumber(e.runs), account: asString(e.account), on }]);
  }
  return rows;
}

function loginTable(env: Env) {
  const raw = env.ANA_LOGINS?.trim();
  if (raw === undefined || !raw.startsWith("{")) return null;
  const doc = asRecord(capturedJsonParse(raw));
  const enabled = doc === null ? null : parseLoginGroup(doc.active, true);
  const disabled = doc?.inactive === undefined ? [] : parseLoginGroup(doc.inactive, false);
  if (
    doc === null ||
    Object.keys(doc).some((k) => !DOC_KEYS.has(k)) ||
    enabled === null ||
    disabled === null
  ) {
    throw new Error("invalid ANA_LOGINS JSON (.env.runs.example)");
  }
  const map = new Map<string, LoginEntry>();
  for (const [k, v] of [...enabled, ...disabled]) {
    const id = loginId(k);
    if (id === null || map.has(id)) throw new Error(`invalid ANA_LOGINS key: ${k}`);
    map.set(id, v);
  }
  return map;
}

const loginsIn = (env: Env): string[] =>
  Object.entries(env)
    .flatMap(([k, v]) => (hasText(v) ? (NUMBERED.exec(k)?.[1] ?? []) : []))
    .toSorted((a, b) => Number(a) - Number(b));

export const tokenOf = (env: Env, login: string): string | undefined =>
  hasText(env[`${TOKEN}${login}`]) ? env[`${TOKEN}${login}`] : undefined;

export function noLogin(env: Env, allowed: readonly string[]): string | null {
  if (allowed.some((login) => tokenOf(env, login) !== undefined)) return null;
  const keys = allowed.length === 0 ? TOKEN : allowed.map((l) => `${TOKEN}${l}`).join(" or ");
  return `no login here: set ${keys} in the process environment, or in a file named with bun --env-file=<file>`;
}

export const allowedLogins = (env: Env): string[] => {
  const table = loginTable(env);
  if (table !== null) return [...table].flatMap(([k, v]) => (v.on && !HOST_PAYERS.has(k) ? [k] : []));
  return (
    env.ANA_LOGINS?.split(",")
      .map((l) => l.trim())
      .filter((l) => l !== "") ?? loginsIn(env)
  );
};

export const keepsItself = (env: Env, login: string | undefined): boolean =>
  env.ANA_KEEP !== "off" && login !== undefined && allowedLogins(env).some((other) => other !== login);

export const plainOnly = (env: Env): boolean => allowedLogins(env).length === 0 && hasText(env[TOKEN]);

export function seatModels(events: readonly LogEvent[], flags: readonly string[]) {
  const values = seatFlagsOf(flags);
  const opening = openingOf(events);
  const settingSolver = asRecord(eventsOf(events, "campaign.setting").at(-1)?.event.data.solver);
  return {
    builder: values.builder ?? opening?.seats.builder?.model,
    examiner: values.examiner ?? opening?.seats.examiner?.model,
    reviewer: values.reviewer ?? opening?.seats.reviewer?.model,
    solver:
      values.solver ??
      opening?.solver?.model ??
      (isString(settingSolver?.model) ? settingSolver.model : undefined),
  };
}

export const billsLogin = (events: readonly LogEvent[], flags: readonly string[]): boolean =>
  Object.values(seatModels(events, flags)).some((m) => textOf(m).startsWith("claude/"));

const valueOf = (list: string | undefined, login: string): string | undefined =>
  (list ?? "")
    .split(",")
    .map((e) => e.trim().split(":"))
    .find(([who]) => who === login)?.[1];

function subOf(env: Env, login: string): { readonly sub: string; readonly runs: string } | null {
  const offered = SUBS[login === CODEX ? "codex" : login === ANTIGRAVITY ? "antigravity" : "claude"];
  const sub = loginTable(env)?.get(login)?.sub ?? valueOf(env.ANA_LOGIN_SUBS, login);
  const runs = sub !== undefined && Object.hasOwn(offered, sub) ? offered[sub] : undefined;
  return sub === undefined || runs === undefined ? null : { sub, runs };
}

export function capOf(env: Env, login: string): string | null {
  const entries = (env.ANA_LOGIN_RUNS ?? "").split(",").map((e) => e.trim().split(":"));
  const tableRuns = loginTable(env)?.get(login)?.runs;
  const own =
    (tableRuns == null ? undefined : String(tableRuns)) ??
    entries.find(([w, m]) => w === login && m !== undefined)?.[1] ??
    subOf(env, login)?.runs;
  if (HOST_PAYERS.has(login)) return own ?? "1";
  return own ?? entries.find(([m, r]) => m !== "" && r === undefined)?.[0] ?? null;
}

export const atCap = (env: Env, allowed: readonly string[], live: readonly Live[]): Set<string> =>
  new Set(
    allowed.filter((login) => {
      const cap = HOST_PAYERS.has(login) ? null : capOf(env, login);
      return cap !== null && live.filter((run) => run.login === login).length >= Number(cap);
    }),
  );

export function fullOn(
  env: Env,
  payer: string | undefined,
  host: string,
  live: readonly Live[],
): string | null {
  if (payer === undefined || !HOST_PAYERS.has(payer)) return null;
  const cap = capOf(env, payer);
  const on = live.filter((run) => run.host === host && run.login === payer).length;
  return on >= Number(cap ?? 1)
    ? `${host} carries ${String(on)} live ${payer} run(s), at most ${cap ?? "1"} per host (ANA_LOGIN_RUNS): pass another --host or omit it`
    : null;
}

const uncounted = (hosts: readonly string[]) => `not counted on ${hosts.join(", ")}: no answer to \`active\``;

export function startRefusal(
  env: Env,
  payer: string | undefined,
  host: string,
  counted: { readonly live: readonly Live[]; readonly unasked: readonly string[] },
  name: string,
): string | null {
  if (payer === undefined) return null;
  if (counted.unasked.length > 0) return uncounted(counted.unasked);
  const others = countedAgainst(counted.live, name);
  return atCap(env, [payer], others).size > 0
    ? `login ${payer} is at its live-run cap across the fleet (ANA_LOGIN_RUNS, ANA_LOGIN_SUBS)`
    : fullOn(env, payer, host, others);
}

export async function freshFleet(target?: string) {
  const { live, unasked } = await liveEverywhere();
  if (target !== undefined && unasked.includes(target)) throw new Error(uncounted([target]));
  if (unasked.length > 0) warn(uncounted(unasked));
  return { live, unavailable: unasked };
}

export async function roomToStart(
  payer: string | undefined,
  host: string,
  name: string,
  stands = "nothing was stopped or started",
  fresh = false,
): Promise<void> {
  if (payer === undefined) return;
  const counted = fresh
    ? { live: (await freshFleet(host)).live, unasked: [] }
    : asGathered(await liveEverywhere());
  const refused = startRefusal(runtimeProcess.env, payer, host, counted, name);
  if (refused !== null) throw new Error(`${name}: ${refused}; ${stands}`);
}

const windowOf = (value: JsonValue | undefined): Window => {
  const w = asRecord(value);
  return { pct: asNumber(w?.utilization), resetsAt: asString(w?.resets_at) };
};

function oauthNotes(body: JsonObject): string[] {
  const notes = NOTED.flatMap(([key, label]) => {
    const { pct } = windowOf(body[key]);
    return pct === null ? [] : [`${label} week ${String(Math.round(pct))}%`];
  });
  for (const entry of asArray(body.limits)) {
    const limit = asRecord(entry);
    const model = asRecord(asRecord(limit?.scope)?.model)?.display_name;
    if (isString(model) && isNumber(limit?.percent)) {
      const group = [limit.group, limit.kind].find(isString) ?? "";
      notes.push(`${model} ${group} ${String(Math.round(limit.percent))}%`.replaceAll(/\s+/gu, " "));
    }
  }
  const extra = asRecord(body.extra_usage);
  if (extra?.is_enabled === true) {
    const lim = isNumber(extra.monthly_limit) ? String(extra.monthly_limit) : "?";
    notes.push(`extra usage ${String(numberOf(extra.used_credits))}/${lim} ${textOf(extra.currency)}`.trim());
  }
  return notes;
}

async function viaOAuthUsage(token: string, agent: string): Promise<Read | { readonly error: string }> {
  const res = await fetch(`${BASE}/api/oauth/usage`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "content-type": "application/json",
      "anthropic-beta": BETA,
      "user-agent": agent,
    },
  });
  if (res.status === 401) return { error: "OAuth request unauthorized: the token needs a new login" };
  if (res.status === 429)
    return {
      error: `the usage endpoint is rate limited (Retry-After ${res.headers.get("retry-after") ?? "?"})`,
    };
  if (!res.ok) {
    const code = /"error_code":"([^"]+)"/u.exec(await res.text())?.[1];
    return { error: `OAuth error: HTTP ${String(res.status)}${code === undefined ? "" : ` – ${code}`}` };
  }
  const body = asRecord(capturedJsonParse(await res.text())) ?? {};
  return {
    via: "oauth-usage",
    fiveHour: windowOf(body.five_hour),
    sevenDay: windowOf(body.seven_day),
    notes: oauthNotes(body),
  };
}

async function viaRateLimitHeaders(token: string, agent: string): Promise<Read | { readonly error: string }> {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": BETA,
      "content-type": "application/json",
      "user-agent": agent,
    },
    body: capturedJsonStringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1,
      system: "You are Claude Code, Anthropic's official CLI for Claude.",
      messages: [{ role: "user", content: "." }],
    }),
  });
  const header = (k: string) => res.headers.get(`anthropic-ratelimit-unified-${k}`);
  if (header("5h-utilization") === null && header("7d-utilization") === null)
    return {
      error: `messages HTTP ${String(res.status)}, no rate-limit headers${res.status === 401 ? " (token revoked or expired)" : ""}`,
    };
  const win = (k: string): Window => {
    const [used, reset, status] = [header(`${k}-utilization`), header(`${k}-reset`), header(`${k}-status`)];
    const resetsAt =
      reset === null ? null : /^\d+$/u.test(reset) ? new Date(Number(reset) * 1000).toISOString() : reset;
    const base: Window = { pct: used === null ? null : Number(used) * 100, resetsAt };
    return status === null ? base : { ...base, status };
  };
  return { via: "ratelimit-headers", fiveHour: win("5h"), sevenDay: win("7d"), notes: [] };
}

function planned(reading: Reading, env: Env): Reading {
  const five = "error" in reading ? null : reading.fiveHour;
  return five !== null &&
    [five.pct, five.resetsAt, five.status].every((v) => v == null) &&
    subOf(env, reading.login)?.sub === "ultra"
    ? { ...reading, fiveHour: null }
    : reading;
}

export async function readLogins(wanted: readonly string[], env: Env): Promise<Reading[]> {
  const version = zeroExitText(runSync(["claude", "--version"], { timeout: VERSION_MS }))?.split(/\s+/u)[0];
  const agent = `claude-code/${textOr(version, "2.1.0")}`;
  return Promise.all(
    wanted.map(async (login): Promise<Reading> => {
      const token = tokenOf(env, login);
      if (token === undefined) {
        return { login, plain: false, error: `no ${TOKEN}${login} in the environment` };
      }
      const plain = env[TOKEN] === token;
      try {
        const first = await viaOAuthUsage(token, agent);
        if (!("error" in first)) return planned({ login, plain, ...first }, env);
        const second = await viaRateLimitHeaders(token, agent);
        if (!("error" in second)) return planned({ login, plain, ...second }, env);
        return { login, plain, error: `${first.error}; ${second.error}` };
      } catch (error) {
        return { login, plain, error: errorMessage(error) };
      }
    }),
  );
}

export async function readNotClosed(wanted: readonly string[], env: Env): Promise<Reading[]> {
  const readings = await readLogins(notClosed(wanted, closures(), Date.now()), env);
  noteReadings(readings);
  return readings;
}

export const room = (readings: readonly Reading[], allowed: readonly string[], spent: ReadonlySet<string>) =>
  readings
    .flatMap((r) =>
      "error" in r ||
      !allowed.includes(r.login) ||
      spent.has(r.login) ||
      !windowOpen(r.sevenDay) ||
      (r.fiveHour !== null && !windowOpen(r.fiveHour))
        ? []
        : [{ login: r.login, reset: resetOf(r.sevenDay.resetsAt) ?? Number.POSITIVE_INFINITY }],
    )
    .toSorted((a, b) => a.reset - b.reset)
    .map(({ login }) => login);

function atReset(w: Window, length: number, now: number): number | null {
  const reset = resetOf(w.resetsAt);
  if (reset === null || w.pct === null) return null;
  const used = length - (reset - now) / 60_000;
  return used <= 0 ? w.pct : (w.pct * length) / used;
}

export function fiveHourWith(reading: Reading, on: number, now: number): number | null {
  if ("error" in reading) return null;
  const { fiveHour } = reading;
  if (fiveHour === null) return 0;
  const { pct } = fiveHour;
  const reset = resetOf(fiveHour.resetsAt);
  if (pct === null || (pct > 0 && reset === null)) return null;
  if (on > 0) return pct + (((atReset(fiveHour, FIVE_HOURS, now) ?? pct) - pct) * (on + 1)) / on;
  return pct + RUN_FIVE_HOUR * (reset === null ? FIVE_HOURS / 60 : Math.max(0, (reset - now) / HOUR_MS));
}

function pace(w: Window, length: number, now: number): string {
  const reset = resetOf(w.resetsAt);
  if (reset === null || w.pct === null) return "";
  if (w.pct >= 100) return "spent";
  const left = (reset - now) / 60_000;
  const used = length - left;
  if (w.pct <= 0 || used <= 0) return "lasts";
  const mins = Math.round(((100 - w.pct) * used) / w.pct);
  return mins >= left
    ? `lasts, ~${String(Math.round(atReset(w, length, now) ?? w.pct))}% at reset`
    : `ends in ${spanOf(mins)} (${clock(now + mins * 60_000)})`;
}

function shown(w: Window, length: number, now: number): string {
  const filled = w.pct === null ? null : Math.min(20, Math.round(w.pct / 5));
  const bar = filled === null ? "?".repeat(20) : "#".repeat(filled) + ".".repeat(20 - filled);
  const pct = w.pct === null ? "  ?" : `${String(Math.round(w.pct)).padStart(3)}%`;
  const reset = resetOf(w.resetsAt);
  const until =
    reset === null
      ? ""
      : `resets in ${spanOf(Math.max(0, Math.round((reset - now) / 60_000))).padEnd(6)} (${clock(reset)})`;
  const said = pace(w, length, now);
  const tail =
    w.status !== undefined && w.status !== "allowed" ? `  ${said.padEnd(26)}  [${w.status}]` : `  ${said}`;
  return `[${bar}] ${pct}  ${until}${tail.trimEnd()}`;
}

export async function liveEverywhere(): Promise<{ live: Live[]; unasked: string[] }> {
  const answers = (await asked(["active", "--here"])).map(({ host, lines }) => ({
    host: host.name,
    live: liveOf(host.name, lines),
  }));
  return {
    live: [...liveHere(), ...answers.flatMap(({ live }) => live ?? [])],
    unasked: answers.flatMap(({ host, live }) => (live === null ? [host] : [])),
  };
}

export function asGathered(
  { live, unasked }: { live: Live[]; unasked: string[] },
  copies = archived(),
): { live: Live[]; unasked: string[] } {
  const gathered = unasked.map((host) => ({
    host,
    own: copies.filter((run) => run.archived === host && isCampaign(run)),
  }));
  return {
    live: [...live, ...gathered.flatMap(({ host, own }) => liveHere(host, [], own))],
    unasked: gathered.flatMap(({ host, own }) => (own.length === 0 ? [host] : [])),
  };
}

function activeLines(
  live: readonly Live[],
  allowed: readonly string[],
  unasked: readonly string[],
  env: Env,
  inactiveHint = "",
): string[] {
  const table = loginTable(env);
  const payers =
    table === null ? [CODEX] : [...table].flatMap(([k, v]) => (v.on && HOST_PAYERS.has(k) ? [k] : []));
  const liveIds = new Set(live.flatMap(({ login }) => login ?? []));
  const named = [...new Set([...allowed, ...payers, ...liveIds])];
  const lines = [...named, null].flatMap((login) => {
    const on = live.filter((run) => run.login === login).map(({ name, host }) => `${name} (${host})`);
    if (login === null && on.length === 0) return [];
    const hostPayer = login !== null && HOST_PAYERS.has(login);
    const head = login === null ? "no login" : hostPayer ? login : `login ${login}`;
    const [cap, sub] = login === null ? [null, null] : [capOf(env, login), subOf(env, login)];
    const of = cap === null || hostPayer ? "" : `/${cap}`;
    const most = hostPayer ? `, at most ${String(cap)} per host` : "";
    return [
      `${head.padEnd(10)}${String(on.length)}${of} live${most}${sub === null ? "" : ` (${sub.sub})`}${on.length === 0 ? "" : `: ${on.join(", ")}`}`,
    ];
  });
  const off = [...(table ?? [])].flatMap(([id, r]) =>
    r.on || liveIds.has(id)
      ? []
      : [`${HOST_PAYERS.has(id) ? id : `claude${id}`}${hasText(r.account) ? ` (${r.account})` : ""}`],
  );
  if (off.length > 0 && inactiveHint !== "hide") lines.push(`inactive  ${off.join(", ")}${inactiveHint}`);
  return unasked.length === 0 ? lines : [...lines, uncounted(unasked)];
}

const sittingOf = ({ name, host, sitting }: Bench): string =>
  `bench ${name} (${host?.name ?? HERE}): ${zeroExitText(runSync(shellOn(host, `${shellPath(sitting)} status | head -n 1`), { timeout: 20_000 })) ?? "no answer"}`;

export async function active(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: { here: FLAG, login: { type: "string" }, codex: FLAG, antigravity: FLAG },
  });
  const { env } = runtimeProcess;
  if (values.here) {
    console.log(
      capturedJsonStringify(
        values.codex
          ? codexAuthStatus()
          : values.antigravity
            ? antigravityAuthStatus()
            : values.login === undefined
              ? liveHere()
              : loginsIn(env).includes(values.login),
      ),
    );
    return;
  }
  const [{ live, unasked }, { closedOnStatus }] = await Promise.all([liveEverywhere(), import("./pulse.ts")]);
  console.log(
    [
      ...activeLines(live, allowedLogins(env), unasked, env),
      ...(await closedOnStatus(live)),
      ...benchesOf(env).map(sittingOf),
    ].join("\n"),
  );
}

function formatReading(
  reading: Reading,
  env: Env,
  allowed: readonly string[],
  on: number,
  now: number,
): string {
  const row = loginTable(env)?.get(reading.login);
  const [sub, cap, account] = [
    subOf(env, reading.login),
    capOf(env, reading.login),
    row?.account ?? valueOf(env.ANA_LOGIN_ACCOUNTS, reading.login),
  ];
  const own = `${reading.login === PLAIN ? `plain ${TOKEN}` : `login ${reading.login}`}${account === undefined ? "" : ` (${account})`}`;
  const state = `${stateWords(reading, row?.on === false ? [reading.login] : allowed, clock)}${row?.on === false ? " · inactive" : ""}`;
  const head = `${own}${sub === null ? "" : ` · ${sub.sub}`}${state} · ${String(on)}${cap === null ? "" : `/${cap}`} active${reading.plain && reading.login !== PLAIN ? `  (= plain ${TOKEN})` : ""}`;
  if ("error" in reading) return `${head}\n  ${reading.error}`;
  return `${head}${reading.fiveHour === null ? "" : `\n  5h    ${shown(reading.fiveHour, FIVE_HOURS, now)}`}\n  week  ${shown(reading.sevenDay, 7 * 1440, now)}${reading.notes.length > 0 ? `\n  ${reading.notes.join(" · ")}` : ""}`;
}

export async function logins(args: readonly string[], readUsage = readLogins): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { json: FLAG, open: FLAG, closed: FLAG, all: FLAG },
  });
  const { env } = runtimeProcess;
  const table = loginTable(env);
  const numbered = loginsIn(env);
  const held =
    table !== null
      ? [...table].flatMap(([k, v]) => ((values.all || v.on) && !HOST_PAYERS.has(k) ? [k] : []))
      : numbered.length === 0 && plainOnly(env)
        ? [PLAIN]
        : numbered;
  if (held.length === 0 && table === null) {
    throw new Error(
      `neither ${TOKEN} nor ${TOKEN}<N> is set: add ${TOKEN} to .env (\`bun run setup --token\`) or pass bun --env-file=<file>`,
    );
  }
  const [readings, counted] = await Promise.all([
    readUsage(positionals.length > 0 ? positionals.map((p) => loginId(p) ?? p) : held, env),
    values.json ? null : liveEverywhere(),
  ]);
  const now = Date.now();
  noteReadings(readings, now);
  const listed = listedBy(readings, values);
  if (counted === null) return console.log(capturedJsonStringify(listed, null, 2));
  const onEach = (login: string) => counted.live.filter((run) => (run.login ?? PLAIN) === login).length;
  const allowed = allowedLogins(env);
  for (const reading of listed) console.log(formatReading(reading, env, allowed, onEach(reading.login), now));
  const subs = held.flatMap((l) => subOf(env, l) ?? []);
  if (subs.length > 0) {
    const kinds = Object.entries(SUBS.claude).flatMap(([sub, runs]) => {
      const n = subs.filter((o) => o.sub === sub).length;
      return n === 0 ? [] : [`${String(n)} ${sub} (${runs} runs each)`];
    });
    const most = held.reduce((s, l) => s + Number(capOf(env, l) ?? 0), 0);
    const on = held.reduce((s, l) => s + onEach(l), 0);
    console.log(`subs  ${kinds.join(", ")}: ${String(on)}/${String(most)} live runs across the logins`);
  }
  const tail = activeLines(
    counted.live.filter((r) => r.login !== null && HOST_PAYERS.has(r.login)),
    [],
    counted.unasked,
    env,
    values.all || positionals.length > 0 ? "hide" : "  (--all to read)",
  );
  if (tail.length > 0) console.log(tail.join("\n"));
}

function resetOf(iso: string | null): number | null {
  const at = iso === null ? Number.NaN : new Date(iso).getTime();
  return Number.isNaN(at) ? null : at;
}
function windowOpen(w: Window): boolean {
  return (w.status ?? "allowed").startsWith("allowed") && (w.pct ?? 0) < 100;
}

export function closedOf(reading: Reading): { until: number | null } | null {
  if ("error" in reading) return null;
  const closed = [reading.fiveHour ?? [], reading.sevenDay].flat().filter((w) => !windowOpen(w));
  if (closed.length === 0) return null;
  const resets = closed.map(({ resetsAt }) => resetOf(resetsAt));
  return { until: resets.includes(null) ? null : Math.max(...resets.flatMap((at) => at ?? [])) };
}

function listedBy(
  readings: readonly Reading[],
  { open, closed }: { readonly open: boolean; readonly closed: boolean },
): readonly Reading[] {
  return !open && !closed
    ? readings
    : readings.filter((r) => !("error" in r) && (closedOf(r) === null ? open : closed));
}

export function stateWords(
  reading: Reading,
  allowed: readonly string[],
  clockOf: (at: number) => string,
): string {
  if ("error" in reading) return "";
  const closed = closedOf(reading);
  const state =
    closed === null ? "open" : `closed${closed.until === null ? "" : ` until ${clockOf(closed.until)}`}`;
  return ` · ${state}${allowed.includes(reading.login) ? "" : " · not in the pool"}`;
}

export function notClosed(wanted: readonly string[], kept: Closures, now: number): string[] {
  return wanted.filter((login) => {
    const c = kept[login];
    return c === undefined || now - c.at >= CLOSED_CACHE_MS || c.until <= now;
  });
}

export function noted(kept: Closures, readings: readonly Reading[], now: number): Closures {
  const next = new Map(Object.entries(kept));
  for (const r of readings) {
    if ("error" in r) continue;
    const until = closedOf(r)?.until ?? null;
    if (until === null) next.delete(r.login);
    else next.set(r.login, { at: now, until });
  }
  return Object.fromEntries([...next].filter(([, { until }]) => until > now));
}

const closuresFile = (): string => join(mainTree(runtimeProcess.cwd()), ".ana", "logins-closed.json");

export function closures(file = closuresFile()): Closures {
  if (!existsSync(file)) return {};
  try {
    const parsed = asRecord(capturedJsonParse(readFileSync(file, "utf8")));
    if (parsed === null) return {};
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([login, entry]) => {
        const r = asRecord(entry);
        return r !== null && isNumber(r.at) && isNumber(r.until)
          ? [[login, { at: r.at, until: r.until }]]
          : [];
      }),
    );
  } catch {
    return {};
  }
}

export function noteReadings(readings: readonly Reading[], now = Date.now(), file = closuresFile()): void {
  return remember(file, capturedJsonStringify(noted(closures(file), readings, now)));
}

function spanOf(mins: number): string {
  return mins >= 1440
    ? `${String(Math.floor(mins / 1440))}d${String(Math.floor((mins % 1440) / 60))}h`
    : `${String(Math.floor(mins / 60))}h${String(mins % 60).padStart(2, "0")}m`;
}
export function clock(at: number): string {
  return new Date(at).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

export async function loginPresent(host: Host, login: string): Promise<boolean> {
  const [result] = await asked(["active", "--here", "--login", login], [host]);
  if (result?.lines == null) throw new Error(`${host.name}: cannot check login presence`);
  const answer = result.lines.join("\n");
  if (answer !== "true" && answer !== "false") throw new Error(`${host.name}: invalid login presence answer`);
  return answer === "true";
}
