import { Info, X } from "lucide-react";
import { type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode, useRef, useState } from "react";
import { type Issue, shortHash, type Tone } from "../models.ts";
import { hasText } from "../../../../src/meta/text.ts";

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
  const hasAside = aside !== undefined && aside !== null;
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
  const hasDetail = detail !== undefined && detail !== null;
  return (
    <Card className={`ana-metric ana-metric--${tone}`}>
      <span aria-hidden className="ana-metric-tick" />
      <div className="ana-metric-label">{label}</div>
      <div className="ana-metric-value">{value}</div>
      {hasDetail ? <div className="ana-metric-detail">{detail}</div> : null}
    </Card>
  );
}
