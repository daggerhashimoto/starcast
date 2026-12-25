import {
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Icon } from "../Icon";
import {
  choicePrice,
  groupChoices,
  priceScale,
  type ChoiceGroup,
  type ModelChoice,
  type PriceScale,
  type Sort,
} from "./modelChoices";
import "../../styles/modelMenu.css";

/** Above this many models, a list gets a search field and a sort switch. */
const SEARCH_FROM = 9;

// The menu, the page and the panel share one order, and the page stays mounted behind the others.
let sharedSort: Sort = "price";
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
function setSort(next: Sort) {
  sharedSort = next;
  listeners.forEach((listener) => listener());
}

export function useModelFilter(choices: ModelChoice[]) {
  const [query, setQuery] = useState("");
  const sort = useSyncExternalStore(subscribe, () => sharedSort);
  const searchable = choices.length >= SEARCH_FROM;
  const groups = useMemo(
    () => groupChoices(choices, searchable ? { query, sort } : { keepOrder: choices.length < 4 }),
    [choices, searchable, query, sort],
  );
  const scale = useMemo(() => priceScale(choices), [choices]);
  return {
    query,
    setQuery,
    sort,
    searchable,
    groups,
    scale,
    first: groups[0]?.rows[0] as ModelChoice | undefined,
    found: groups.reduce((sum, group) => sum + group.rows.length, 0),
    total: choices.length,
  };
}

export type ModelFilter = ReturnType<typeof useModelFilter>;

export function ModelSearch({
  filter,
  input,
  onEnter,
}: {
  filter: ModelFilter;
  input: RefObject<HTMLInputElement | null>;
  onEnter: (choice: ModelChoice) => void;
}) {
  const { query, setQuery, sort, first, found, total } = filter;
  return (
    <div className="sc-pick-tools">
      <div className="sc-pick-search">
        <Icon name="search" size={17} />
        <input
          ref={input}
          type="text"
          role="searchbox"
          aria-label="Search models by name or maker"
          placeholder={`Search ${total} models`}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (query.trim() && first) onEnter(first);
            } else if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            }
          }}
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => {
              setQuery("");
              input.current?.focus();
            }}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>
      <div className="sc-pick-sort" role="group" aria-label="Sort models">
        {(["price", "maker"] as const).map((by) => (
          <button key={by} type="button" aria-pressed={sort === by} onClick={() => setSort(by)}>
            {by === "price" ? "Price" : "Maker"}
          </button>
        ))}
      </div>
      <span role="status" className="sr-only">
        {!query.trim()
          ? ""
          : first
            ? `${found} found. Press Enter for ${first.model.name}.`
            : "No models found."}
      </span>
    </div>
  );
}

const rowsIn = (root: HTMLElement | null, also = "") =>
  Array.from(root?.querySelectorAll<HTMLButtonElement>(`.sc-pick:not(:disabled)${also}`) ?? []);

/**
 * Arrow keys, Home and End move between rows. Typing on a row goes back to the search field.
 * `also` adds controls after the rows, and `click` picks a row on arrival, as a radio group does.
 */
export function listKeys(
  e: KeyboardEvent<HTMLElement>,
  root: HTMLElement | null,
  input: HTMLInputElement | null,
  { also = "", click = false }: { also?: string; click?: boolean } = {},
) {
  if (e.defaultPrevented || e.nativeEvent.isComposing) return;
  const items = rowsIn(root, also);
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) {
    // From the search field or the sort switch into the list.
    if (e.key !== "ArrowDown" && !(e.key === "ArrowUp" && !click)) return;
    e.preventDefault();
    const start =
      e.key === "ArrowUp"
        ? items.at(-1)
        : ((!input?.value && items.find((el) => el.tabIndex === 0)) || items[0]);
    start?.focus();
    return;
  }
  const forward = e.key === "ArrowDown" || (click && e.key === "ArrowRight");
  const back = e.key === "ArrowUp" || (click && e.key === "ArrowLeft");
  if (forward || back || e.key === "Home" || e.key === "End") {
    e.preventDefault();
    if (back && index === 0 && input) {
      input.focus();
      return;
    }
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? items.length - 1
          : (index + (forward ? 1 : -1) + items.length) % items.length;
    items[next].focus();
    if (click && items[next].matches(".sc-pick")) items[next].click();
  } else if (
    input &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    ((e.key.length === 1 && e.key !== " ") || e.key === "Backspace")
  ) {
    // The key press itself lands in the field.
    input.focus();
  }
}

/** Scrolls the model someone just picked, or else the current one, into view, with a whole row at the top edge of the list. */
function revealRow(area: HTMLElement | null) {
  const row =
    area?.querySelector<HTMLElement>(".sc-pick[data-pending]") ??
    area?.querySelector<HTMLElement>('.sc-pick:is([aria-checked="true"], [aria-pressed="true"])');
  if (!area || !row) return;
  const edge = area.getBoundingClientRect().top;
  const top = row.getBoundingClientRect().top - edge;
  // The scale and the group's label stay in place over the rows.
  const labels = area.querySelectorAll<HTMLElement>(".sc-pick-axis, .is-relay > .sc-pick-label");
  const cover = [...labels].reduce((sum, el) => sum + el.offsetHeight, 0);
  if (top >= cover && top + row.offsetHeight <= area.clientHeight - 20) return;
  area.scrollTop += top - (area.clientHeight - row.offsetHeight) / 2;
  const cut = rowsIn(area).find((el) => el.getBoundingClientRect().bottom - edge > cover + 1);
  // The first row of a maker brings the maker's name with it.
  const start = cut?.previousElementSibling?.matches(".sc-pick-maker") ? cut.parentElement : cut;
  if (start) area.scrollTop += start.getBoundingClientRect().top - edge - cover;
}

/** Results start at the top. Without a search, the current model is in view. */
export function useReveal(
  list: RefObject<HTMLElement | null>,
  { query, sort }: ModelFilter,
  selected?: string,
) {
  const searching = !!query.trim();
  useLayoutEffect(() => {
    if (searching && list.current) list.current.scrollTop = 0;
  }, [list, query, searching]);
  useLayoutEffect(() => {
    if (!searching) revealRow(list.current);
  }, [list, sort, searching, selected]);
}

export const GROUP = {
  disputable: { label: "Can be disputed", note: "Challenge a mismatch" },
  relay: { label: "Can’t be disputed", note: "From a relay" },
} as const;

export function GroupLabel({
  id,
  group,
  children,
}: {
  id: string;
  group: ChoiceGroup["id"];
  children?: ReactNode;
}) {
  return (
    <span className="sc-pick-label">
      <span id={id}>
        {group === "disputable" && <Icon name="dispute" size={15} />}
        {GROUP[group].label}
      </span>
      <small>
        {GROUP[group].note}
        {group === "disputable" && <span className="sc-desktop-only"> on Stellar</span>}
      </small>
      {children}
    </span>
  );
}

/** A price as a length. Each tick is ten times the one before it. */
export function PriceRibbon({ choice, scale }: { choice: ModelChoice; scale: PriceScale }) {
  const at = scale.at(choice);
  return (
    <span className="sc-pick-ribbon" aria-hidden="true">
      {at !== null && <i style={{ width: `${(at * 100).toFixed(2)}%` }} />}
    </span>
  );
}

export function choiceFacts(choice: ModelChoice) {
  return [
    choice.freeReplies && `${choice.freeReplies} free a day`,
    choice.summary,
    choice.context && `${choice.context} context`,
    choice.thinks && "thinks",
    choice.customUrl && "Custom URL",
  ]
    .filter(Boolean)
    .join(" · ");
}

const TONE = {
  Ready: "",
  "Checking…": "",
  "Needs provider": " is-warn",
  "No quote": " is-off",
  Offline: " is-off",
};

type RowRole = "menuitemradio" | "radio" | "button";

interface RowProps {
  choice: ModelChoice;
  scale: PriceScale;
  role: RowRole;
  dense: boolean;
  /** Says who made the model, when no heading above the row does. */
  showMaker: boolean;
  tabbable: boolean;
  first: boolean;
  pending: boolean;
  disabled: boolean;
  onPick: (choice: ModelChoice) => void;
}

const ModelRow = memo(function ModelRow({
  choice,
  scale,
  role,
  dense,
  showMaker,
  tabbable,
  first,
  pending,
  disabled,
  onPick,
}: RowProps) {
  const { model, selected, bound, status, context, thinks, maker, freeReplies } = choice;
  const price = status === "Ready" ? choicePrice(choice) : null;
  // The name takes over the space that another row uses for "thinks".
  const wide = dense && (bound || !thinks);
  return (
    <button
      type="button"
      role={role === "button" ? undefined : role}
      aria-checked={role === "button" ? undefined : selected}
      aria-pressed={role === "button" ? selected : undefined}
      className={`sc-pick${dense ? " is-dense" : ""}${wide ? " is-wide" : ""}${freeReplies ? " is-free" : ""}${first ? " is-first" : ""}`}
      data-pending={pending || undefined}
      tabIndex={tabbable ? 0 : -1}
      disabled={disabled}
      title={model.modelId}
      onClick={() => onPick(choice)}
    >
      <span className="sc-pick-mark">{selected && <Icon name="check" size={14} />}</span>
      <span className="sc-pick-name">
        <span>
          <strong>{model.name}</strong> {bound && <em>This chat</em>}
        </span>{" "}
        {dense && showMaker && !bound && <small>{maker}</small>}
        {!dense && <small>{choiceFacts(choice)}</small>}
      </span>{" "}
      {dense && !wide && <span className="sc-pick-thinks">thinks</span>}{" "}
      {dense && (
        <span className="sc-pick-context">
          {freeReplies ? (
            <b>
              {freeReplies} free<span> a day</span>
            </b>
          ) : (
            <>
              {context}
              {context && <span> context</span>}
            </>
          )}
        </span>
      )}{" "}
      <span className={`sc-pick-price${price ? "" : TONE[status]}`}>
        {price ?? status}
        {price &&
          choice.money.isPayment &&
          (dense ? (
            <span className="sr-only"> per 1M tokens</span>
          ) : (
            <small> / 1M tokens</small>
          ))}
      </span>
      <PriceRibbon choice={choice} scale={scale} />
    </button>
  );
});

/** Rows arrive sorted by maker, so each maker is one run. */
function byMaker(rows: ModelChoice[]) {
  const makers = new Map<string, ModelChoice[]>();
  for (const row of rows) makers.set(row.maker, [...(makers.get(row.maker) ?? []), row]);
  return [...makers];
}

interface GroupsProps {
  filter: ModelFilter;
  role: RowRole;
  dense: boolean;
  pendingKey?: string | null;
  disabled: boolean;
  onPick: (choice: ModelChoice) => void;
}

export function ModelGroups({ filter, role, dense, pendingKey, disabled, onPick }: GroupsProps) {
  const { groups, scale, sort, query, searchable, first, setQuery } = filter;
  const id = useId();
  const rows = groups.flatMap((group) => group.rows);
  if (!rows.length)
    return (
      <p className="sc-pick-empty">
        No model matches “{query.trim()}”.
        <button type="button" className="sc-text-action sc-mint" onClick={() => setQuery("")}>
          Show all models
        </button>
      </p>
    );
  // One stop for the Tab key. Arrow keys reach the rest.
  const stop = (rows.find((row) => row.selected) ?? rows[0]).key;
  const row = (choice: ModelChoice, compact: boolean, showMaker: boolean) => (
    <ModelRow
      key={choice.key}
      choice={choice}
      scale={scale}
      role={role}
      dense={compact}
      showMaker={showMaker}
      tabbable={choice.key === stop}
      first={!!query.trim() && choice === first}
      pending={choice.key === pendingKey}
      disabled={disabled}
      onPick={onPick}
    />
  );
  return groups.map((group) => {
    // Disputable models keep their roomy row, so they stand out from a long catalog.
    const compact = dense && group.id === "relay";
    const makers = compact && searchable && sort === "maker";
    return (
      <div
        key={group.id}
        role="group"
        aria-labelledby={`${id}-${group.id}`}
        className={`sc-pick-group is-${group.id}`}
      >
        <GroupLabel id={`${id}-${group.id}`} group={group.id}>
          {dense && group === groups.at(-1) && <span className="sc-pick-unit">per 1M tokens</span>}
        </GroupLabel>
        {makers
          ? byMaker(group.rows).map(([maker, list], i) => (
              <div
                key={maker}
                role="group"
                aria-labelledby={`${id}-maker-${i}`}
                className="sc-pick-makers"
              >
                <span id={`${id}-maker-${i}`} className="sc-pick-maker">
                  {maker}
                </span>
                {list.map((choice) => row(choice, true, false))}
              </div>
            ))
          : group.rows.map((choice) => row(choice, compact, true))}
      </div>
    );
  });
}

/** Lines up a small mark on every row with the labels of the scale. */
export function tickMarks({ ticks }: PriceScale) {
  return ticks
    .map(({ at }) => `linear-gradient(#ffffff38, #ffffff38) ${(at * 100).toFixed(2)}% 0 / 1px 100% no-repeat`)
    .join(", ");
}

/** The scale for the ribbons below it, with a stroke for every model on the list. */
export function PriceAxis({ choices, scale }: { choices: ModelChoice[]; scale: PriceScale }) {
  return (
    <div className="sc-pick-axis" aria-hidden="true">
      {choices.map((choice) => {
        const at = scale.at(choice);
        return (
          at !== null && (
            <i
              key={choice.key}
              className={choice.selected ? "is-chosen" : undefined}
              style={{ left: `${(at * 100).toFixed(2)}%` }}
            />
          )
        );
      })}
      {scale.ticks.map(({ at, label }) => (
        <span key={label} style={{ left: `${at * 100}%` }}>
          {label}
        </span>
      ))}
    </div>
  );
}
