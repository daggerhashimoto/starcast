import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { Sheet } from "../../components/Controls";
import { Icon } from "../../components/Icon";
import { model, models, rate, type Model } from "../sim";
import "./picker.css";

export interface ModelPickerProps {
  value: string;
  onChange: (id: string) => void;
  /** Defaults to every model. */
  options?: Model[];
  label?: string;
  disabled?: boolean;
}

interface Group {
  tier: Model["tier"];
  makers: [maker: string, list: Model[]][];
}
const plain = (text: string) => text.toLowerCase().replace(/[-_\s]+/g, " ");

function group(list: Model[]): Group[] {
  return (["checkable", "relay"] as const)
    .map((tier) => {
      const makers = new Map<string, Model[]>();
      for (const m of list)
        if (m.tier === tier) makers.set(m.maker, [...(makers.get(m.maker) ?? []), m]);
      for (const found of makers.values()) found.sort((a, b) => a.output - b.output);
      return { tier, makers: [...makers].sort(([a], [b]) => a.localeCompare(b)) };
    })
    .filter((g) => g.makers.length > 0);
}

function List({
  value,
  options,
  label,
  query,
  onQuery,
  onChoose,
  onClose,
}: {
  value: string;
  options: Model[];
  label: string;
  query: string;
  onQuery: (query: string) => void;
  onChoose: (id: string) => void;
  onClose?: () => void;
}) {
  const id = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => {
    const words = plain(query).trim().split(" ");
    return group(options.filter((m) => words.every((w) => plain(`${m.name} ${m.maker}`).includes(w))));
  }, [options, query]);
  const flat = groups.flatMap((g) => g.makers.flatMap(([, list]) => list));
  const [picked, setPicked] = useState(value);
  const active = flat.some((m) => m.id === picked) ? picked : flat[0]?.id;

  // Only ever scroll the list. scrollIntoView would move the page behind it too.
  function reveal(centre: boolean) {
    const box = scroller.current;
    const row = box?.querySelector(".is-active");
    if (!box || !row) return;
    const outer = box.getBoundingClientRect();
    const inner = row.getBoundingClientRect();
    if (centre) box.scrollTop += inner.top - outer.top - (outer.height - inner.height) / 2;
    else if (inner.top < outer.top + 34) box.scrollTop -= outer.top + 34 - inner.top;
    else if (inner.bottom > outer.bottom - 8) box.scrollTop += inner.bottom - outer.bottom + 8;
  }
  // A plain effect, because the list has no size until the popover or sheet around it has opened.
  useEffect(() => reveal(true), []);

  function onKeyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    const at = flat.findIndex((m) => m.id === active);
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[event.key];
    if (step && flat.length) {
      const next = at + step;
      const wraps = Math.abs(step) === 1;
      const to = wraps
        ? (next + flat.length) % flat.length
        : Math.max(0, Math.min(flat.length - 1, next));
      flushSync(() => setPicked(flat[to].id));
      reveal(false);
    } else if (event.key === "Enter" && (event.target as HTMLElement).tagName === "INPUT") {
      if (active) onChoose(active);
    } else if (event.key === "Escape" && query) {
      onQuery("");
    } else if (event.key === "Escape" && onClose) {
      onClose();
    } else return;
    // The page around this may use the same keys to send a message or close a dialog.
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div className="nx-pick-list" onKeyDown={onKeyDown}>
      <div className="nx-pick-search">
        <Icon name="search" size={16} />
        <input
          type="search"
          role="combobox"
          aria-label={`Search ${options.length} models`}
          aria-expanded="true"
          aria-controls={id}
          aria-autocomplete="list"
          aria-activedescendant={active ? `${id}-${active}` : undefined}
          placeholder="Search by name or maker"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="done"
          value={query}
          onChange={(event) => {
            onQuery(event.target.value);
            setPicked("");
            if (scroller.current) scroller.current.scrollTop = 0;
          }}
        />
      </div>
      <div className="nx-pick-head" aria-hidden="true">
        <span>Dollars per 1M tokens</span>
        <span>Read</span>
        <span>Write</span>
      </div>
      <div ref={scroller} className="nx-pick-scroll" id={id} role="listbox" aria-label={label} tabIndex={-1}>
        {groups.map((g) => (
          <div key={g.tier} className={`nx-pick-tier is-${g.tier}`}>
            <p className="nx-pick-title" role="presentation">
              {g.tier === "checkable" ? "You can dispute its replies" : "Resold, so you can’t dispute these"}
            </p>
            {g.makers.map(([maker, list]) => (
              <div key={maker} role="group" aria-label={maker} className="nx-pick-maker">
                {list.map((m, i) => (
                  <div
                    key={m.id}
                    id={`${id}-${m.id}`}
                    role="option"
                    aria-selected={m.id === value}
                    aria-label={`${m.name}, ${maker}. ${rate(m.input)} to read, ${rate(m.output)} to write.${m.speed ? ` ${m.speed} tokens a second.` : ""}`}
                    className={`nx-pick-row${m.id === active ? " is-active" : ""}`}
                    onPointerMove={(event) => {
                      if (event.pointerType === "mouse" && m.id !== active) setPicked(m.id);
                    }}
                    onClick={() => onChoose(m.id)}
                  >
                    <span className={`nx-pick-by${i ? " is-repeat" : ""}`}>{maker}</span>
                    <span className="nx-pick-name">
                      {m.name}
                      {m.id === value && <Icon name="check" size={13} />}
                    </span>
                    {m.speed && <span className="nx-pick-speed">{m.speed} tokens/s</span>}
                    <span className="nx-pick-price">{rate(m.input)}</span>
                    <span className="nx-pick-price is-write">{rate(m.output)}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        ))}
        {!flat.length && (
          <div className="nx-pick-none">
            <p>Nothing here matches “{query.trim()}”.</p>
            <button type="button" className="sc-text-action sc-mint" onClick={() => onQuery("")}>
              Show every model
            </button>
          </div>
        )}
      </div>
      <p className="sr-only" role="status">
        {query && `${flat.length} ${flat.length === 1 ? "model" : "models"}`}
      </p>
    </div>
  );
}

const GAP = 8;
const EDGE = 12;
/** Opens on the side with room. Both the place and the height stay put while you type. */
function place(pop: HTMLElement, anchor: DOMRect, height: number) {
  const below = innerHeight - anchor.bottom - GAP - EDGE;
  const above = anchor.top - GAP - EDGE;
  const up = below < Math.min(height, 360) && above > below;
  const tall = Math.min(height, Math.max(200, up ? above : below));
  const { offsetWidth } = pop;
  const left = Math.max(EDGE, Math.min(anchor.left, innerWidth - offsetWidth - EDGE));
  const top = up ? anchor.top - GAP - tall : anchor.bottom + GAP;
  pop.style.height = `${tall}px`;
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.max(EDGE, Math.min(top, innerHeight - tall - EDGE))}px`;
  pop.classList.toggle("is-up", up);
}

/** One button showing the model's name. Opens a searchable list with prices. */
export function ModelPicker({
  value,
  onChange,
  options = models,
  label = "Model",
  disabled,
}: ModelPickerProps) {
  const [open, setOpen] = useState<"popover" | "sheet" | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [query, setQuery] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const shown = disabled ? null : open;
  const current = model(value);

  function show(first = "") {
    setQuery(first);
    setLeaving(false);
    setOpen(matchMedia("(width < 700px)").matches ? "sheet" : "popover");
  }
  function hide() {
    setOpen(null);
    button.current?.focus({ preventScroll: true });
  }
  function choose(id: string) {
    if (id !== value) onChange(id);
    if (open === "sheet") setLeaving(true);
    else hide();
  }

  // The popover sits in the browser's top layer, so no parent can clip it, and it still works
  // inside a dialog because it stays next to its button in the page.
  useLayoutEffect(() => {
    const el = pop.current;
    if (shown !== "popover" || !el) return;
    el.showPopover();
    const height = Math.min(540, el.scrollHeight + 2);
    const move = () => button.current && place(el, button.current.getBoundingClientRect(), height);
    move();
    const input = el.querySelector("input");
    input?.focus({ preventScroll: true });
    addEventListener("scroll", move, { capture: true, passive: true });
    addEventListener("resize", move);
    return () => {
      removeEventListener("scroll", move, { capture: true });
      removeEventListener("resize", move);
    };
  }, [shown]);
  useEffect(() => {
    if (shown !== "popover") return;
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!pop.current?.contains(target) && !button.current?.contains(target)) setOpen(null);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [shown]);

  const list = (
    <List
      value={current.id}
      options={options}
      label={label}
      query={query}
      onQuery={setQuery}
      onChoose={choose}
      onClose={shown === "popover" ? hide : undefined}
    />
  );
  return (
    <span className="nx-pick">
      <button
        ref={button}
        type="button"
        className="nx-pick-button"
        aria-label={`${label}: ${current.name}`}
        aria-haspopup="listbox"
        aria-expanded={!!shown}
        disabled={disabled}
        onClick={() => (shown ? hide() : show())}
        onKeyDown={(event) => {
          const { key, ctrlKey, metaKey, altKey } = event;
          if (ctrlKey || metaKey || altKey) return;
          // Like a native select: arrows open it, and so does typing a name.
          if (key === "ArrowDown" || key === "ArrowUp") show();
          else if (/^[a-z0-9]$/i.test(key)) show(key);
          else return;
          event.preventDefault();
        }}
      >
        <Icon name="model" size={18} />
        <span>{current.name}</span>
        <Icon name="down" size={13} />
      </button>
      {shown === "popover" && (
        <div ref={pop} popover="manual" className="nx-pick-pop">
          {list}
        </div>
      )}
      {shown === "sheet" && (
        <Sheet
          title={label}
          compact
          className="nx-pick-sheet"
          retiring={leaving}
          onClose={() => setOpen(null)}
        >
          {list}
        </Sheet>
      )}
    </span>
  );
}
