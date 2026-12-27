import { type RefObject, useMemo, useState } from "react";
import { rate } from "../components/format.js";
import type { ReasoningEffort } from "../lib/protocol.js";
import { Ic } from "./icons.js";
import { type ModelRow, SORTS, type Sort, searchModels } from "./models.js";
import { Popover } from "./parts.js";

interface ModelPickerProps {
  anchor: RefObject<HTMLElement | null>;
  rows: ModelRow[];
  chosenId: string | null;
  sort: Sort;
  setSort: (sort: Sort) => void;
  isLoading: boolean;
  hasError: boolean;
  /** Another seller would get what was said so far. */
  hasMessages: boolean;
  onReload: () => void;
  onChoose: (id: string) => void;
  onClose: () => void;
}

export function ModelPicker(props: ModelPickerProps) {
  const { rows, sort, isLoading, hasError } = props;
  const [query, setQuery] = useState("");
  const found = useMemo(() => searchModels(rows, query), [rows, query]);
  const choose = (id: string) => {
    props.onChoose(id);
    props.onClose();
  };
  return (
    <Popover anchor={props.anchor} label="Models" className="models" rows=".model:enabled" onClose={props.onClose}>
      <label className="find">
        <Ic name="search" size={13} />
        <input type="search" placeholder="Search models" aria-label="Search models" value={query} spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            const first = found.find((row) => row.blocked === null);
            if (event.key === "Enter" && !event.nativeEvent.isComposing && first) choose(first.id);
          }} />
      </label>
      <div className="rows" role="listbox" aria-label="Models">
        {found.map((row) => (
          <button type="button" role="option" className="mi model" key={row.id} aria-selected={row.id === props.chosenId}
            disabled={row.blocked !== null} onClick={() => choose(row.id)}>
            <span className="tick">{row.id === props.chosenId && <Ic name="check" size={13} />}</span>
            <span className="grow">{row.name}<small>{row.blocked ?? row.facts}</small></span>
            <span className="cost num">{rate(row.outputNusd)} out<small>{rate(row.inputNusd)} in</small></span>
          </button>
        ))}
      </div>
      {found.length === 0 && (
        <p className="none" role="status">
          {query ? "No models found" : isLoading ? "Loading models…" : hasError ? "Can’t load the models." : "No models are for sale right now."}
        </p>
      )}
      {hasError && (
        <div className="foot">
          {rows.length > 0 && <span>Prices may be out of date.</span>}
          <button type="button" disabled={isLoading} onClick={props.onReload}>Try Again</button>
        </div>
      )}
      {props.hasMessages && <div className="foot">A new seller gets this chat’s earlier messages. If it is not encrypted, encrypted ones stay out.</div>}
      <div className="foot">
        <span>Prices are per 1M tokens</span>
        <button type="button" title="Sort by price, speed or checks passed"
          onClick={() => props.setSort(SORTS[(SORTS.indexOf(sort) + 1) % SORTS.length]!)}>Sorted by {sort}</button>
      </div>
    </Popover>
  );
}

export const EFFORTS: readonly { value: ReasoningEffort | null; label: string }[] = [
  { value: null, label: "Auto" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Max" },
];

export function EffortPicker({ anchor, effort, onChoose, onClose }: {
  anchor: RefObject<HTMLElement | null>; effort: ReasoningEffort | null;
  onChoose: (effort: ReasoningEffort | null) => void; onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} label="Effort" onClose={onClose}>
      <p className="foot">How long it thinks before it answers</p>
      <div role="radiogroup" aria-label="Effort">
        {EFFORTS.map(({ value, label }) => (
          <button type="button" role="radio" className="mi" key={label} aria-checked={effort === value}
            onClick={() => {
              onChoose(value);
              onClose();
            }}>
            <span className="tick">{effort === value && <Ic name="check" size={13} />}</span>{label}
          </button>
        ))}
      </div>
    </Popover>
  );
}
