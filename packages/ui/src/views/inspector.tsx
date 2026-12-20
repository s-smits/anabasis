import { type KeyboardEvent, type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import {
  AGENT_DIR,
  BYTECODE,
  GUIDE_FILE,
  TOOL_TREE_DIR,
  TOOLS_SPEC_FILE,
} from "../../../../src/meta/bundle-layout.ts";
import { isString, type JsonValue } from "../../../../src/meta/json-shape.ts";
import { hasText, plural } from "../../../../src/meta/text.ts";
import { Callout } from "../components/layout.tsx";
import { Badge, Button } from "../components/primitives.tsx";
import { RecordView } from "../components/record.tsx";
import { ExamSide } from "../components/table.tsx";
import { type Of, useEvent, useHarness, useHarnessDiff, useHarnessFile } from "../live.ts";
import type { CampaignReading, FileContent, HarnessDiff, HarnessFile, Tier } from "../models.ts";
import type { Navigation } from "../route.ts";
import { useHeld, useLate } from "../waited.ts";
import { AnswerIssues, harnessLabel } from "./drill.tsx";
import { bytes, time } from "./format.ts";

const PARTS: readonly (readonly [string, (path: string) => boolean])[] = [
  ["Guide", (path) => path === `${AGENT_DIR}${GUIDE_FILE}`],
  ["Tool definitions", (path) => path === TOOLS_SPEC_FILE || path === `${AGENT_DIR}tools.ts`],
  ["Programs", (path) => path.startsWith(`${TOOL_TREE_DIR}/bin/`)],
  ["Library", (path) => path.startsWith(`${TOOL_TREE_DIR}/lib/`)],
  ["Docs", (path) => path.startsWith(`${TOOL_TREE_DIR}/docs/`)],
  ["Toolchain", (path) => path.startsWith(`${TOOL_TREE_DIR}/`)],
];
export const PART_NAMES: readonly string[] = [...PARTS.map(([part]) => part), "Other"];

export const partOf = (path: string): string => PARTS.find(([, holds]) => holds(path))?.[0] ?? "Other";

function useBuildFiles<File extends { readonly path: string }>(
  files: readonly File[],
): { listed: File[]; toggle: React.JSX.Element | null } {
  const [shown, setShown] = useState(false);
  const built = files.filter(({ path }) => BYTECODE.test(path)).length;
  const rank = (path: string) => PART_NAMES.indexOf(partOf(path));
  const listed = (shown ? files : files.filter(({ path }) => !BYTECODE.test(path))).toSorted(
    (a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path),
  );
  const toggle =
    built === 0 ? null : (
      <button type="button" className="ana-evidence-link ana-build-toggle" onClick={() => setShown(!shown)}>
        {shown
          ? `Hide ${plural(built, "bytecode cache file")}`
          : `${plural(built, "bytecode cache file")} hidden`}
      </button>
    );
  return { listed, toggle };
}

export function useHarnessFiles(of: Of, digest: string) {
  const files = useHarness(of, digest);
  const held = useHeld(digest, files.current ? files.data : null);
  return { files, ...held, ...useBuildFiles(held.view?.files ?? []) };
}

interface InspectorPayload {
  readonly content: FileContent;
  readonly value: JsonValue;
  readonly truncated: boolean;
  readonly bytes: number | null;
}

function FileInspector({
  label,
  path,
  payload,
  loading,
  error,
  onClose,
  children,
}: {
  label: string;
  path: string;
  payload: InspectorPayload | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  children?: ReactNode;
}): React.JSX.Element {
  const origin = useRef<Element | null>(null);
  const pane = useCallback((element: HTMLElement) => {
    origin.current = document.activeElement;
    element.focus({ preventScroll: true });
    return () => {
      const back = origin.current;
      const held = element.contains(document.activeElement) || document.activeElement === document.body;
      if (back instanceof HTMLElement && back.isConnected && held) back.focus({ preventScroll: true });
    };
  }, []);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      onClose();
    }
  };
  return (
    <aside
      ref={pane}
      tabIndex={-1}
      className="ana-inspector"
      aria-label={label}
      aria-busy={loading}
      onKeyDown={onKeyDown}
    >
      <div className="ana-inspector-head">
        <div>
          <span>{label}</span>
          <strong>{path}</strong>
        </div>
        <Button onClick={onClose}>Close</Button>
      </div>
      {hasText(error) ? <Callout tone="bad">{error}</Callout> : null}
      {children}
      {payload === null ? null : (
        <>
          <div className="ana-record-meta">
            <span>{payload.content}</span>
            {payload.bytes === null ? null : <span>{bytes(payload.bytes)}</span>}
            {payload.truncated ? <Badge tone="warn">truncated</Badge> : null}
          </div>
          {isString(payload.value) ? (
            <pre className="ana-file-content">{payload.value}</pre>
          ) : (
            <RecordView key={path} value={payload.value} />
          )}
        </>
      )}
    </aside>
  );
}

interface DiffLine {
  readonly kind: "hunk" | "add" | "remove" | "same" | "note";
  readonly old: number | null;
  readonly fresh: number | null;
  readonly text: string;
}

type Shown = { readonly path: string; readonly digest: string } & (
  | { readonly kind: "file"; readonly file: string; readonly answer: HarnessFile }
  | { readonly kind: "diff"; readonly answer: HarnessDiff }
);

const LABELS = { file: "Harness file", diff: "Harness diff" } as const;

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;
const SIGNS = { hunk: "", add: "+", remove: "−", same: "", note: "" } as const;
const CHANGE_TONES = { added: "good", removed: "bad", changed: "neutral" } as const;

function diffLines(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let [old, fresh] = [0, 0];
  let started = false;
  for (const line of diff.split("\n")) {
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      started = true;
      [old, fresh] = [Number(hunk[1]), Number(hunk[2])];
      lines.push({ kind: "hunk", old: null, fresh: null, text: line });
      continue;
    }
    if (!started || line === "") continue;
    if (line.startsWith("+")) {
      lines.push({ kind: "add", old: null, fresh, text: line.slice(1) });
      fresh += 1;
    } else if (line.startsWith("-")) {
      lines.push({ kind: "remove", old, fresh: null, text: line.slice(1) });
      old += 1;
    } else if (line.startsWith("\\")) {
      lines.push({ kind: "note", old: null, fresh: null, text: line.slice(1).trim() });
    } else {
      lines.push({ kind: "same", old, fresh, text: line.slice(1) });
      [old, fresh] = [old + 1, fresh + 1];
    }
  }
  return lines;
}

export function HarnessFiles({
  of,
  digest,
  current,
  navigation,
}: {
  of: Of;
  digest: string;
  current: string | null;
  navigation: Navigation;
}): React.JSX.Element {
  const { files, view, stale, slow, listed, toggle } = useHarnessFiles(of, digest);
  if (files.error !== null && !files.current) return <p className="ana-faint">{files.error}</p>;
  return (
    <div aria-busy={stale} inert={stale}>
      {slow ? <p className="ana-faint">Reading the harness's files</p> : null}
      {view === null ? null : <AnswerIssues answer={view} />}
      {view === null ? null : (
        <ul className="ana-file-links">
          {listed.map((file) => (
            <li key={file.path}>
              <button
                type="button"
                className={`ana-evidence-link ${file.path === current ? "is-current" : ""}`}
                aria-current={file.path === current ? "true" : undefined}
                onClick={() => navigation.push({ harness: digest, file: file.path, diff: null, event: null })}
              >
                {file.path}
              </button>
              <small>{bytes(file.bytes)}</small>
            </li>
          ))}
        </ul>
      )}
      {toggle}
    </div>
  );
}

function DiffView({ diff }: { diff: HarnessDiff }) {
  const { listed, toggle } = useBuildFiles(diff.files);
  return (
    <div className="ana-diff">
      <p className="ana-faint">{plural(diff.files.length, "file")} changed</p>
      <AnswerIssues answer={diff} />
      {diff.files.length === 0 ? (
        <p className="ana-exam-side">The two harnesses' agent files are the same</p>
      ) : null}
      {listed.map((file, at) => (
        <DiffFile key={file.path} file={file} open={at === 0} />
      ))}
      {toggle}
    </div>
  );
}

function DiffFile({ file, open }: { file: HarnessDiff["files"][number]; open: boolean }) {
  const lines = file.diff === null ? [] : diffLines(file.diff);
  const added = lines.filter((line) => line.kind === "add").length;
  const removed = lines.filter((line) => line.kind === "remove").length;
  return (
    <details className="ana-diff-file" open={open} aria-label={`${file.path}, ${file.change}`}>
      <summary>
        <code>{file.path}</code>
        <Badge tone={CHANGE_TONES[file.change]}>{file.change}</Badge>
        <span className="ana-num">
          {file.diff === null ? (
            "not diffed"
          ) : (
            <>
              +{added} −{removed}
            </>
          )}
        </span>
      </summary>
      <table className="ana-diff-lines">
        <tbody>
          {lines.map((line, at) => (
            <tr key={`${String(at)}:${line.kind}`} className={`is-${line.kind}`}>
              <td className="ana-diff-no">{line.old ?? ""}</td>
              <td className="ana-diff-no">{line.fresh ?? ""}</td>
              <td className="ana-diff-sign" aria-label={line.kind === "same" ? undefined : line.kind}>
                {SIGNS[line.kind]}
              </td>
              <td className="ana-diff-text">{line.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

function EventBody({ campaign, index, tier }: { campaign: string; index: number; tier: Tier }) {
  const live = useEvent(campaign, tier === "exam" ? index : null);
  const late = useLate(tier === "exam" ? live : null);
  if (tier === "default" || live.refused === "exam-side") return <ExamSide what="a raw event's payload" />;
  if (live.data === null || live.error !== null) {
    return <p className="ana-faint">{live.error ?? (late ? "Reading the event." : "")}</p>;
  }
  return (
    <>
      {late ? <p className="ana-faint">Reading the event</p> : null}
      <div className="ana-record-meta">
        <span>{live.data.kind}</span>
        <time>{time(live.data.at)}</time>
      </div>
      <AnswerIssues answer={live.data} />
      <RecordView key={live.key} value={live.data.data} defaultExpanded="all" />
    </>
  );
}

function payloadOf(answer: HarnessFile) {
  return answer.value === null && answer.issues.length > 0
    ? null
    : { content: answer.content, value: answer.value, truncated: answer.truncated, bytes: answer.bytes };
}

function useNamed(of: Of, reading: CampaignReading | null, route: Navigation["route"]) {
  const digest = route.harness;
  const harness = harnessLabel(reading, digest);
  const path = digest === null ? null : route.file;
  const from = digest === null || path !== null ? null : route.diff;
  const file = useHarnessFile(of, digest, path);
  const diff = useHarnessDiff(of, from, digest);
  let named: { readonly kind: Shown["kind"]; readonly path: string; readonly error: string | null } | null =
    null;
  if (path !== null) {
    named = { kind: "file", path: `${harness} / ${path}`, error: file.error };
  } else if (from !== null) {
    named = { kind: "diff", path: `${harnessLabel(reading, from)} to ${harness}`, error: diff.error };
  }
  const head = named?.path ?? null;
  const ready = useMemo((): Shown | null => {
    if (digest === null || head === null) return null;
    if (path !== null) {
      return file.current && file.data !== null
        ? { kind: "file", path: head, digest, file: path, answer: file.data }
        : null;
    }
    return diff.current && diff.data !== null
      ? { kind: "diff", path: head, digest, answer: diff.data }
      : null;
  }, [digest, head, path, file.current, file.data, diff.current, diff.data]);
  return { named, ready };
}

export function Inspector({
  navigation,
  reading,
}: {
  navigation: Navigation;
  reading: CampaignReading | null;
}): React.JSX.Element | null {
  const { route } = navigation;
  const close = () => navigation.push({ file: null, diff: null, event: null });
  const campaign = reading?.row.key ?? null;
  const of: Of = { key: campaign, since: reading?.row.lastEventAt ?? null };
  const { named, ready } = useNamed(of, reading, route);
  const { view, stale, slow } = useHeld(named === null ? null : `${named.kind} ${named.path}`, ready);
  if (named !== null && route.harness !== null) {
    const shown = view;
    const listing = shown ?? { ...named, digest: route.harness };
    const listed = listing.kind === "file" ? listing.digest : null;
    return (
      <FileInspector
        label={LABELS[shown?.kind ?? named.kind]}
        path={shown?.path ?? named.path}
        payload={shown?.kind === "file" ? payloadOf(shown.answer) : null}
        loading={ready === null}
        error={named.error}
        onClose={close}
      >
        {slow ? <p className="ana-faint">Reading {named.path}.</p> : null}
        <div aria-busy={stale} inert={stale}>
          {shown === null ? null : shown.kind === "file" ? (
            <AnswerIssues answer={shown.answer} />
          ) : (
            <DiffView diff={shown.answer} />
          )}
        </div>
        {campaign === null || listed === null ? null : (
          <HarnessFiles
            of={of}
            digest={listed}
            current={shown?.kind === "file" ? shown.file : route.file}
            navigation={navigation}
          />
        )}
      </FileInspector>
    );
  }
  if (route.event === null) return null;
  return (
    <FileInspector
      label="Event"
      path={`#${String(route.event)}`}
      payload={null}
      loading={false}
      error={null}
      onClose={close}
    >
      {campaign === null ? null : (
        <EventBody campaign={campaign} index={route.event} tier={reading?.tier ?? "default"} />
      )}
    </FileInspector>
  );
}
