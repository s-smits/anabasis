import Fuse from "fuse.js";
import { Check, ChevronDown, Search as SearchIcon } from "lucide-react";
import {
  type ComponentProps,
  type FocusEvent,
  memo,
  type ReactNode,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { keyIfDefined } from "#src/meta/json-shape.ts";

export function Filters({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="ana-filters">{children}</div>;
}

export function Search({
  value,
  onChange,
  placeholder,
  ...input
}: { value: string; onChange: (value: string) => void; placeholder: string } & Omit<
  ComponentProps<"input">,
  "type" | "value" | "onChange" | "placeholder"
>): React.JSX.Element {
  return (
    <div className="ana-search">
      <SearchIcon aria-hidden="true" />
      <input
        aria-label={placeholder}
        {...input}
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
    </div>
  );
}

interface PickerOption {
  value: string;
  label: string;
  detail?: string;
  note?: string;
}

interface PickerGroup {
  key: string;
  label: string | null;
  options: readonly PickerOption[];
}

interface Entry {
  readonly group: string | null;
  readonly option: PickerOption;
}

const EVERY = "\u0000every";

const FUZZY = {
  keys: [
    { name: "option.label", weight: 2 },
    { name: "group", weight: 1 },
    { name: "option.value", weight: 1 },
    { name: "option.detail", weight: 0.5 },
    { name: "option.note", weight: 0.5 },
  ],
  threshold: 0.4,
  ignoreLocation: true,
  useExtendedSearch: true,
};

function scrollNearest(option: HTMLButtonElement | null): void {
  option?.scrollIntoView({ block: "nearest" });
}

function keepFocus(event: React.MouseEvent): void {
  if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
}

function focusAtEnd(input: HTMLInputElement | null): void {
  input?.focus();
  input?.setSelectionRange(input.value.length, input.value.length);
}

function narrowed(groups: readonly PickerGroup[], query: string): readonly PickerGroup[] {
  if (query.trim() === "") return groups;
  const entries: Entry[] = groups.flatMap((group) =>
    group.options.map((option) => ({ group: group.label, option })),
  );
  const rank = new Map(
    new Fuse(entries, FUZZY).search(query.trim()).map(({ item }, at) => [item.option, at]),
  );
  const rankOf = (option: PickerOption) => rank.get(option) ?? Infinity;
  const best = (group: PickerGroup) => Math.min(...group.options.map(rankOf));
  return groups
    .map((group) => ({
      ...group,
      options: group.options
        .filter((option) => rank.has(option))
        .toSorted((one, other) => rankOf(one) - rankOf(other)),
    }))
    .toSorted((one, other) => best(one) - best(other));
}

function typed(event: React.KeyboardEvent): boolean {
  return event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
}

interface PickerProps {
  readonly label: string;
  readonly value: string | null;
  readonly groups: readonly PickerGroup[];
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly filtered?: boolean;
  readonly chosen?: ReadonlySet<string>;
  readonly shown?: { readonly label: string; readonly detail?: string };
  readonly icon?: typeof Check;
}

function usePicker({ value, groups, onChange, filtered, chosen }: PickerProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();

  const { visible, flat, indexOf } = useMemo(() => {
    const kept = narrowed(groups, query);
    const options = kept.flatMap((group) => group.options);
    return {
      visible: kept,
      flat: options,
      indexOf: new Map(options.map((option, index) => [option.value, index])),
    };
  }, [groups, query]);
  const empty = groups.every((group) => group.options.length === 0);

  function close() {
    setOpen(false);
    setQuery("");
  }

  function commit(index: number) {
    const option = flat[index];
    if (option !== undefined) onChange(option.value);
    if (chosen !== undefined) return;
    close();
    trigger.current?.focus();
  }
  const ticked = (option: PickerOption) => chosen?.has(option.value) ?? option.value === value;

  function filterTo(next: string) {
    setQuery(next);
    setActive(0);
    setOpen(true);
  }

  function onBlur(event: FocusEvent<HTMLDivElement>) {
    if (!(
      event.relatedTarget instanceof globalThis.Node && event.currentTarget.contains(event.relatedTarget)
    )) {
      close();
    }
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (empty) return;
    const inBox = event.target instanceof HTMLInputElement;
    if (event.key === "Escape") {
      event.preventDefault();
      if (query === "") {
        close();
        trigger.current?.focus();
      } else filterTo("");
      return;
    }
    if (event.key === "Tab") {
      close();
      return;
    }
    if (inBox) {
      if (!["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    } else if (filtered === true && typed(event) && event.key !== " ") {
      event.preventDefault();
      filterTo(event.key);
      return;
    }
    if (open && !inBox && (event.key === "Home" || event.key === "End")) {
      event.preventDefault();
      setActive(event.key === "Home" ? 0 : flat.length - 1);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setActive(value === null ? 0 : (indexOf.get(value) ?? 0));
        setOpen(true);
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => (flat.length === 0 ? 0 : (index + step + flat.length) % flat.length));
      return;
    }
    if (event.key === "Enter" || (event.key === " " && !inBox)) {
      event.preventDefault();
      if (open && flat.length > 0) commit(active);
      else if (open) close();
      else {
        setActive(value === null ? 0 : (indexOf.get(value) ?? 0));
        setOpen(true);
      }
    }
  }

  return {
    open,
    active,
    query,
    trigger,
    id,
    visible,
    flat,
    indexOf,
    empty,
    close,
    commit,
    ticked,
    filterTo,
    setActive,
    setOpen,
    onBlur,
    onKeyDown,
  };
}

function Options({
  id,
  groups,
  indexOf,
  active,
  many,
  ticked,
  onActive,
  onCommit,
}: {
  id: string;
  groups: readonly PickerGroup[];
  indexOf: ReadonlyMap<string, number>;
  active: number;
  many: boolean;
  ticked: (option: PickerOption) => boolean;
  onActive: (index: number) => void;
  onCommit: (index: number) => void;
}) {
  return (
    <div
      id={`${id}-listbox`}
      role="listbox"
      aria-multiselectable={many ? true : undefined}
      aria-labelledby={`${id}-label`}
    >
      {groups
        .filter((group) => group.options.length > 0)
        .map((group) => (
          <div
            className="ana-picker-group"
            key={group.key}
            role="group"
            aria-label={group.label ?? undefined}
          >
            {group.label === null ? null : (
              <div className="ana-picker-group-label" aria-hidden="true">
                {group.label}
              </div>
            )}
            {group.options.map((option) => {
              const index = indexOf.get(option.value) ?? 0;
              return (
                <button
                  type="button"
                  role="option"
                  id={`${id}-option-${index}`}
                  ref={index === active ? scrollNearest : undefined}
                  tabIndex={-1}
                  aria-selected={ticked(option)}
                  key={option.value}
                  className={`ana-picker-option ${index === active ? "is-active" : ""} ${
                    ticked(option) ? "is-current" : ""
                  }`}
                  onMouseEnter={() => onActive(index)}
                  onClick={() => onCommit(index)}
                >
                  <Check className="ana-picker-tick" />
                  <span>
                    {option.label}
                    {option.detail === undefined ? null : <small> {option.detail}</small>}
                    {option.note === undefined ? null : (
                      <small className="ana-picker-note">{option.note}</small>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
    </div>
  );
}

function PickerInner(props: PickerProps) {
  const { label, value, groups, placeholder = "Nothing to select", filtered = false, shown, chosen } = props;
  const { icon: Icon } = props;
  const { open, active, query, trigger, id, visible, flat, indexOf, empty, ...on } = usePicker(props);
  const { close, commit, ticked, filterTo, setActive, setOpen, onBlur, onKeyDown } = on;
  const current = shown ?? groups.flatMap((group) => group.options).find((option) => option.value === value);
  return (
    <div className={`ana-picker ${open ? "is-open" : ""}`} onBlur={onBlur}>
      <span className="ana-picker-label" id={`${id}-label`}>
        {label}
      </span>
      <div className="ana-picker-field">
        <button
          ref={trigger}
          type="button"
          role="combobox"
          className="ana-picker-button"
          disabled={empty}
          aria-haspopup="listbox"
          aria-autocomplete={filtered ? "list" : undefined}
          aria-expanded={open}
          aria-labelledby={`${id}-label ${id}-value`}
          aria-controls={open ? `${id}-listbox` : undefined}
          aria-activedescendant={open && flat.length > 0 ? `${id}-option-${active}` : undefined}
          onClick={() => {
            setActive(value === null ? 0 : (indexOf.get(value) ?? 0));
            if (open) close();
            else setOpen(true);
            trigger.current?.focus();
          }}
          onKeyDown={onKeyDown}
        >
          {Icon === undefined ? null : <Icon className="ana-picker-icon" aria-hidden="true" />}
          <span className="ana-picker-value" id={`${id}-value`} title={current?.label}>
            {current?.label ?? placeholder}
            {current?.detail === undefined ? null : <small> {current.detail}</small>}
          </span>
          <ChevronDown />
        </button>
        {open ? (
          <div className="ana-picker-panel" onMouseDown={keepFocus}>
            {filtered ? (
              <div className="ana-picker-filter">
                <Search
                  ref={focusAtEnd}
                  value={query}
                  onChange={filterTo}
                  placeholder="Type to filter"
                  aria-label={`Filter ${label.toLowerCase()}s`}
                  aria-controls={`${id}-listbox`}
                  aria-activedescendant={flat.length > 0 ? `${id}-option-${active}` : undefined}
                  onKeyDown={onKeyDown}
                />
                {query === "" ? null : (
                  <span aria-live="polite">
                    {flat.length === 0
                      ? "nothing matches"
                      : `${String(flat.length)} ${flat.length === 1 ? "match" : "matches"}`}
                  </span>
                )}
              </div>
            ) : null}
            <Options
              id={id}
              groups={visible}
              indexOf={indexOf}
              active={active}
              many={chosen !== undefined}
              ticked={ticked}
              onActive={setActive}
              onCommit={commit}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

export const Picker = memo(PickerInner);

export function Choose({
  label,
  chosen,
  onChange,
  values,
  every,
  format = (item: string) => item,
  detail,
}: {
  label: string;
  chosen: readonly string[];
  onChange: (chosen: readonly string[]) => void;
  values: readonly string[];
  every: { readonly label: string; readonly detail?: string };
  format?: (value: string) => string;
  detail?: (value: string) => string;
}): React.JSX.Element {
  const ticked = new Set(chosen.length === 0 ? [EVERY] : chosen);
  const groups = [
    {
      key: label,
      label: null,
      options: [
        { value: EVERY, ...every },
        ...values.map((item) => ({
          value: item,
          label: format(item),
          ...keyIfDefined("detail", detail?.(item)),
        })),
      ],
    },
  ];
  return (
    <Picker
      label={label}
      value={chosen[0] ?? EVERY}
      chosen={ticked}
      groups={groups}
      onChange={(item) =>
        onChange(
          item === EVERY
            ? []
            : chosen.includes(item)
              ? chosen.filter((each) => each !== item)
              : [...chosen, item],
        )
      }
      shown={{ label: chosen.length === 0 ? every.label : chosen.map(format).join(", ") }}
      filtered
    />
  );
}
