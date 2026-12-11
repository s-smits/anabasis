import type { ComponentProps, ReactNode } from "react";
import { Search as SearchIcon } from "lucide-react";

export function Filters({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="ana-filters">{children}</div>;
}

export function Search({
  value,
  onChange,
  placeholder,
  ...input
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
} & Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "placeholder">): React.JSX.Element {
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
