import { useState } from "react";
import { asRecord, isString, type JsonValue } from "../../../../src/meta/json-shape.ts";
import type { ToolCall, Turn } from "../models.ts";
import { money } from "../views/format.ts";
import { Badge, Button } from "./primitives.tsx";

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
