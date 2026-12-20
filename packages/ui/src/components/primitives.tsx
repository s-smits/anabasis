import { ArrowLeft, Info, X } from "lucide-react";
import {
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  useCallback,
  useRef,
  useState,
} from "react";
import type { Ending as SolveEnding } from "../../../../src/kernel/solve.ts";
import {
  asRecord,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  type JsonObject,
  type JsonValue,
} from "../../../../src/meta/json-shape.ts";
import { hasText } from "../../../../src/meta/text.ts";
import type { Live } from "../live.ts";
import {
  type Answer,
  type CampaignReading,
  type Issue,
  shortHash,
  type Tone,
  type ToolCall,
  type Turn,
} from "../models.ts";
import type { Navigation, RouteChange } from "../route.ts";
import { digestText, money } from "../views/campaign-data.ts";

const COPIED_MS = 1400;

export function Badge({
  tone = "neutral",
  children,
  className = "",
  ...props
}: HTMLAttributes<HTMLSpanElement> & { tone?: Tone }): React.JSX.Element {
  return (
    <span className={`ana-badge ana-badge--${tone} ${className}`} {...props}>
      {children}
    </span>
  );
}

export function Card({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}): React.JSX.Element {
  return <div className={`ana-card ${className}`}>{children}</div>;
}

export function Button({
  children,
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>): React.JSX.Element {
  return (
    <button type="button" className={`ana-button ${className}`} {...props}>
      {children}
    </button>
  );
}

export function Code({ children }: { children: ReactNode }): React.JSX.Element {
  return <code className="ana-code">{children}</code>;
}

export function HashValue({
  value,
  length = 20,
  absent = "not recorded",
}: {
  value: string | null | undefined;
  length?: number;
  absent?: string;
}): React.JSX.Element {
  const [state, setState] = useState<"idle" | "copied" | "revealed">("idle");
  const shown = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copied = () => {
    clearTimeout(shown.current);
    setState("copied");
    shown.current = setTimeout(() => setState("idle"), COPIED_MS);
  };
  if (!hasText(value)) return <code className="ana-code">{absent}</code>;
  const short = shortHash(value, length);
  if (short === value) return <code className="ana-code">{value}</code>;
  return (
    <button
      type="button"
      className={`ana-code ana-hash is-${state}`}
      title={value}
      aria-label={state === "revealed" ? `Copy ${value}` : `Copy full hash ${value}`}
      onClick={() => {
        const clipboard: Clipboard | undefined = navigator.clipboard;
        if (clipboard === undefined) {
          setState((current) => (current === "revealed" ? "idle" : "revealed"));
          return;
        }
        clipboard
          .writeText(value)
          .then(copied, () => setState((current) => (current === "revealed" ? "idle" : "revealed")));
      }}
    >
      {state === "copied" ? "copied" : state === "revealed" ? value : short}
    </button>
  );
}

export function NoSignal({
  title,
  children,
  tone = "neutral",
}: {
  title: string;
  children: ReactNode;
  tone?: Tone;
}): React.JSX.Element {
  return (
    <div className={`ana-nosignal ana-nosignal--${tone}`}>
      <span aria-hidden className="ana-nosignal-rule" />
      <strong>{title}</strong>
      <p>{children}</p>
    </div>
  );
}

export function Disclosure({
  title,
  children,
  defaultOpen = false,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
}): React.JSX.Element {
  return (
    <details className="ana-disclosure" {...(defaultOpen ? { open: true } : {})}>
      <summary>
        <span className="ana-caret" aria-hidden>
          ›
        </span>
        {title}
      </summary>
      <div className="ana-disclosure-body">{children}</div>
    </details>
  );
}

export function IssueCallout({
  issue,
  onDismiss,
}: {
  issue: Issue;
  onDismiss?: () => void;
}): React.JSX.Element {
  const [where, setWhere] = useState(false);
  return (
    <Callout tone={issue.level === "error" ? "bad" : "warn"}>
      <span>
        {issue.message.charAt(0).toUpperCase() + issue.message.slice(1)}
        {where ? <small className="ana-callout-source">{issue.source}</small> : null}
      </span>
      <span className="ana-callout-tools">
        <button
          type="button"
          className="ana-callout-tool"
          aria-label="Where this comes from"
          aria-expanded={where}
          title={issue.source}
          onClick={() => setWhere(!where)}
        >
          <Info aria-hidden="true" />
        </button>
        {onDismiss === undefined ? null : (
          <button type="button" className="ana-callout-tool" aria-label="Dismiss" onClick={onDismiss}>
            <X aria-hidden="true" />
          </button>
        )}
      </span>
    </Callout>
  );
}

export function Callout({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: Tone;
}): React.JSX.Element {
  return <div className={`ana-callout ana-callout--${tone}`}>{children}</div>;
}

export function Section({
  title,
  children,
  aside,
  className,
}: {
  title?: string;
  children: ReactNode;
  aside?: ReactNode;
  className?: string;
}): React.JSX.Element {
  const hasAside = aside != null;
  return (
    <section className={className === undefined ? "ana-section" : `ana-section ${className}`}>
      {hasText(title) || hasAside ? (
        <div className="ana-section-head">
          {hasText(title) ? <h2>{title}</h2> : null}
          {hasAside ? <div className="ana-section-aside">{aside}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function MetricGrid({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="ana-metric-grid">{children}</div>;
}

export function MetricCard({
  label,
  value,
  detail,
  tone = "neutral",
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  tone?: Tone;
}): React.JSX.Element {
  const hasDetail = detail != null;
  return (
    <Card className={`ana-metric ana-metric--${tone}`}>
      <span aria-hidden className="ana-metric-tick" />
      <div className="ana-metric-label">{label}</div>
      <div className="ana-metric-value">{value}</div>
      {hasDetail ? <div className="ana-metric-detail">{detail}</div> : null}
    </Card>
  );
}

const shownArguments = (args: JsonValue): string => {
  const command = asRecord(args)?.command;
  return isString(command) ? command : JSON.stringify(args, null, 2);
};

function glimpseOf(args: JsonValue | null): string | null {
  const record = args === null ? undefined : asRecord(args);
  const first = isString(record?.command) ? record.command : Object.values(record ?? {}).find(isString);
  return first?.trim().split("\n")[0] ?? null;
}

function ToolCallDetail({ call }: { call: ToolCall }): React.JSX.Element {
  const glimpse = glimpseOf(call.args);
  return (
    <li>
      <details className="ana-tool-call">
        <summary>
          <span>{call.seq}</span>
          <strong>{call.tool}</strong>
          <code className="ana-tool-glimpse">{glimpse}</code>
          {call.ms === null ? null : <small>{Math.round(call.ms)} ms</small>}
          {call.isError ? <Badge tone="bad">error</Badge> : null}
          {!call.isError && call.unfinished ? <Badge tone="warn">unfinished</Badge> : null}
          <span className="ana-caret" aria-hidden>
            ›
          </span>
        </summary>
        <div className="ana-tool-content">
          <h4>{call.tool === "bash" ? "Command" : "Arguments"}</h4>
          {call.args === null ? <p>Arguments not recorded</p> : <pre>{shownArguments(call.args)}</pre>}
          <h4>Result</h4>
          {call.result === null ? <p>Result not recorded</p> : <pre>{call.result}</pre>}
          {call.truncated ? <p className="ana-note">The result is cut; the whole call is its event</p> : null}
        </div>
      </details>
    </li>
  );
}

const FIRST_TURNS = 40;
const FIRST_CHARACTERS = 480;

function TurnText({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  if (text.trim() === "") return null;
  const long = text.length > FIRST_CHARACTERS;
  return (
    <div className="ana-turn-text">
      <p>{long && !whole ? `${text.slice(0, FIRST_CHARACTERS)}…` : text}</p>
      {long ? (
        <button type="button" className="ana-evidence-link" onClick={() => setWhole((value) => !value)}>
          {whole ? "Show less" : "Show the whole turn"}
        </button>
      ) : null}
    </div>
  );
}

export function Trace({
  turns,
  calls,
}: {
  turns: readonly Turn[];
  calls: readonly ToolCall[];
}): React.JSX.Element {
  const [all, setAll] = useState(false);
  if (turns.length === 0 && calls.length === 0) {
    return <p className="ana-exam-side">No turns or tool calls recorded</p>;
  }
  const ordered = turns.toSorted((one, other) => one.index - other.index);
  const shown = all ? ordered : ordered.slice(0, FIRST_TURNS);
  const numbers = new Set(ordered.map((turn) => turn.turn));
  const loose = calls.filter((call) => !numbers.has(call.turn));
  return (
    <div className="ana-trace">
      <ol className="ana-turns">
        {shown.map((turn) => {
          const own = calls.filter((call) => call.turn === turn.turn);
          return (
            <li key={turn.index} className="ana-turn">
              <div className="ana-turn-head">
                <strong>Turn {turn.turn}</strong>
                <span>{own.length === 1 ? "1 call" : `${String(own.length)} calls`}</span>
                {turn.stopReason === null || turn.stopReason === "toolUse" ? null : (
                  <span>{turn.stopReason}</span>
                )}
                {turn.billed === null ? null : <span className="ana-num">{money(turn.billed)}</span>}
                {turn.error === null ? null : (
                  <Badge tone="bad" title={turn.error}>
                    error
                  </Badge>
                )}
              </div>
              <TurnText text={turn.text} />
              {own.length === 0 ? null : (
                <ol className="ana-tool-list">
                  {own.map((call) => (
                    <ToolCallDetail key={call.index} call={call} />
                  ))}
                </ol>
              )}
            </li>
          );
        })}
      </ol>
      {ordered.length > shown.length ? (
        <Button onClick={() => setAll(true)}>Show all {ordered.length} turns</Button>
      ) : null}
      {loose.length === 0 ? null : (
        <ol className="ana-tool-list">
          {loose.map((call) => (
            <ToolCallDetail key={call.index} call={call} />
          ))}
        </ol>
      )}
    </div>
  );
}

function recordLabel(key: string) {
  const words = key.replaceAll(/([a-z0-9])([A-Z])/gu, "$1 $2").replaceAll(/[_-]/gu, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function itemLabel(index: string, value: JsonObject | readonly unknown[]): string {
  const toolName = asRecord(value)?.toolName;
  if (isString(toolName)) return `${Number(index) + 1}. ${toolName}`;
  const first = Array.isArray(value) ? undefined : Object.entries(value)[0];
  if (first && (isString(first[1]) || isNumber(first[1]) || isBoolean(first[1]))) {
    return `${recordLabel(first[0])}: ${String(first[1])}`;
  }
  return `Item ${Number(index) + 1}`;
}

function RecordGroup({
  value,
  defaultExpanded,
}: {
  value: JsonObject | readonly unknown[];
  defaultExpanded: boolean | "all";
}) {
  const [open, setOpen] = useState(Boolean(defaultExpanded));
  const count = Object.keys(value).length;
  if (count === 0) {
    return <span className="ana-record-empty">0 {Array.isArray(value) ? "items" : "fields"}</span>;
  }
  return (
    <details className="ana-record-group" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <small>
          {count} {Array.isArray(value) ? "items" : "fields"}
        </small>
      </summary>
      {open ? <RecordView value={value} defaultExpanded={defaultExpanded === "all" ? "all" : false} /> : null}
    </details>
  );
}

export function RecordView({
  value,
  defaultExpanded = false,
}: {
  value: unknown;
  defaultExpanded?: boolean | "all";
}): React.JSX.Element {
  const [page, setPage] = useState(0);
  if (value == null) return <span className="ana-note">Not recorded</span>;
  const group = Array.isArray(value) ? value : asRecord(value);
  if (group === null) {
    const shown = value === true ? "Yes" : "No";
    const leaf = isString(value) ? value : isBoolean(value) ? shown : JSON.stringify(value);
    return <span className="ana-record-value">{leaf}</span>;
  }
  const entries = Object.entries(group);
  if (entries.length === 0) return <span className="ana-note">None</span>;
  const start = Math.min(page * 100, Math.floor((entries.length - 1) / 100) * 100);
  return (
    <div className={`ana-record${defaultExpanded === true ? " ana-record-input" : ""}`}>
      <dl>
        {entries.slice(start, start + 100).map(([key, item]) => (
          <div key={key} className="ana-record-field">
            {Array.isArray(item) || isRecord(item) ? (
              <>
                <dt>{Array.isArray(group) ? itemLabel(key, item) : recordLabel(key)}</dt>
                <dd>
                  <RecordGroup
                    value={item}
                    defaultExpanded={
                      defaultExpanded === "all" ? "all" : defaultExpanded && Array.isArray(item)
                    }
                  />
                </dd>
              </>
            ) : (
              <>
                <dt>{recordLabel(key)}</dt>
                <dd>
                  <RecordView value={item} />
                </dd>
              </>
            )}
          </div>
        ))}
      </dl>
      {entries.length > 100 ? (
        <div className="ana-record-pages">
          <button
            type="button"
            className="ana-button"
            disabled={start === 0}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </button>
          <span>
            {start + 1}–{Math.min(start + 100, entries.length)} of {entries.length}
          </span>
          <button
            type="button"
            className="ana-button"
            disabled={start + 100 >= entries.length}
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}

const entered = new Set<string>();
const SIDE_LABELS = {
  old: "reference",
  fresh: "new",
  practice: "practice",
  other: "reference again",
} as const;

export function enter(navigation: Navigation, change: RouteChange): void {
  navigation.push(change);
  entered.add(globalThis.location.search);
}

function leave(navigation: Navigation, change: RouteChange): void {
  if (entered.delete(globalThis.location.search)) globalThis.history.back();
  else navigation.push(change);
}

export function useDrill(selected: string | null) {
  const [list, detail] = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const [last, setLast] = useState<string | null>(selected);
  if (selected !== null && selected !== last) setLast(selected);
  const turn = useCallback(
    (marker: HTMLSpanElement | null) => {
      if (marker === null) return;
      if (selected !== null) {
        detail.current?.focus({ preventScroll: true });
        window.scrollTo({ top: 0, behavior: "instant" });
      } else if (last !== null) {
        list.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(last)}"]`)?.focus();
      }
    },
    [selected, last],
  );
  const key = selected === null ? `list ${last ?? ""}` : `detail ${selected}`;
  return {
    list,
    detail,
    marker: (
      <span hidden>
        <span key={key} ref={turn} />
      </span>
    ),
  };
}

export function DetailHead({
  navigation,
  back,
  backLabel,
  title,
  kind,
  badges,
  children,
}: {
  navigation: Navigation;
  back: RouteChange;
  backLabel: string;
  title: string;
  kind: string;
  badges?: ReactNode;
  children?: ReactNode;
}): React.JSX.Element {
  return (
    <header className="ana-detail-head">
      <Button onClick={() => leave(navigation, back)} aria-label={backLabel} title={backLabel}>
        <ArrowLeft size={18} aria-hidden="true" />
      </Button>
      <div className="ana-detail-title">
        <h2>
          <span>{title}</span>
          <small>{kind}</small>
        </h2>
        {children === undefined ? null : <p>{children}</p>}
      </div>
      {badges === undefined ? null : <div className="ana-detail-badges">{badges}</div>}
    </header>
  );
}

type FactItems = readonly (readonly [string, ReactNode])[];

function renderFacts(items: FactItems, className: string, wide: string | null): React.JSX.Element {
  return (
    <dl className={className}>
      {items.map(([label, value]) => (
        <div key={label} className={label === wide ? "is-wide" : undefined}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Facts({ items }: { items: FactItems }): React.JSX.Element {
  return renderFacts(items, "ana-facts", null);
}

export function RowFacts({ items, wide }: { items: FactItems; wide: string | null }): React.JSX.Element {
  return renderFacts(items, "ana-facts ana-facts--row", wide);
}

export function DrillPane({
  paneRef,
  label,
  busy,
  hidden,
  children,
}: {
  paneRef: RefObject<HTMLDivElement | null>;
  label: string;
  busy: true | undefined;
  hidden: boolean;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div
      ref={paneRef}
      className="ana-drill"
      tabIndex={-1}
      aria-label={label}
      aria-busy={busy}
      hidden={hidden}
    >
      {children}
    </div>
  );
}

export function AnswerIssues({ answer }: { answer: Answer }): React.JSX.Element[] {
  return answer.issues.map((issue) => (
    <IssueCallout key={`${issue.source}:${issue.message}`} issue={issue} />
  ));
}

export function Pending<Value>({ live, what }: { live: Live<Value>; what: string }): React.JSX.Element {
  if (live.error !== null) {
    return (
      <NoSignal title={`${what} could not be read`} tone="bad">
        {live.error}
      </NoSignal>
    );
  }
  return <NoSignal title={`Reading ${what}`}>The detail is loading</NoSignal>;
}

export function endingOf(ending: SolveEnding | null): { readonly label: string; readonly tone: Tone } {
  if (ending === null) return { label: "open", tone: "info" };
  if (ending.outcome === "pass") return { label: "valid", tone: "good" };
  if (ending.outcome === "flagged") return { label: "flagged", tone: "bad" };
  return { label: ending.kind, tone: ending.outcome === "fail" ? "bad" : "warn" };
}

export function EndingBadge({ ending }: { ending: SolveEnding | null }): React.JSX.Element {
  const { label, tone } = endingOf(ending);
  return <Badge tone={tone}>{label}</Badge>;
}

export const sideLabel = (side: keyof typeof SIDE_LABELS): string => SIDE_LABELS[side];

export const harnessLabel = (
  reading: Pick<CampaignReading, "names"> | null,
  digest: string | null,
): string => (digest === null ? "none" : digestText(digest, reading?.names ?? {}));
