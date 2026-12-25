import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatController } from "../../lib/useChats";
import { Icon } from "../Icon";
import { pickModel, switchModel, useModelChoices, type ModelChoice } from "./modelChoices";
import { listKeys, ModelGroups, ModelSearch, useModelFilter, useReveal } from "./ModelList";
import type { Navigation } from "./navigation";

interface ModelDropdownProps {
  chat: ChatController;
  nav: Navigation;
  home?: boolean;
  offline?: boolean;
}

export function ModelDropdown({
  chat,
  nav,
  home = false,
  offline,
}: ModelDropdownProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const prevPanelRef = useRef(nav.panel);
  const menuId = useId();

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const prevPanel = prevPanelRef.current;
    prevPanelRef.current = nav.panel;
    if (!open) return;
    if (chat.busy || (nav.panel && nav.panel !== prevPanel)) {
      close(false);
    }
  }, [open, nav.panel, chat.busy, close]);

  const freeOnly = Boolean(chat.free?.only || chat.info?.free_tier?.only);
  const showRelay = chat.isRelay && !freeOnly;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`sc-model-trigger${open ? " is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={
          chat.slotMismatch
            ? `This provider serves ${chat.slotMismatch.name} · Switch model`
            : offline
              ? `${chat.activeModel.name} offline · Switch model`
              : `${chat.activeModel.name} · Switch model`
        }
        onMouseDown={(event) => {
          // WebKit can focus the surrounding pane on press. That dismisses
          // the menu before the trigger's click and opens it again.
          if (open) event.preventDefault();
        }}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <Icon name="model" size={19} />
        <span className="sc-model-name">{chat.activeModel.shortName}</span>
        {(chat.slotMismatch || offline || showRelay || (!home && chat.checking)) && (
          <small
            className={
              home && offline ? "sr-only" : offline || chat.slotMismatch ? "sc-offline" : undefined
            }
          >
            {chat.slotMismatch
              ? "Needs provider"
              : offline
                ? "Offline"
                : chat.checking
                  ? "Checking"
                  : "Relay"}
          </small>
        )}
        <Icon name="down" size={13} className="sc-model-caret" />
      </button>

      {open &&
        createPortal(
          <ModelMenu
            id={menuId}
            chat={chat}
            nav={nav}
            home={home}
            trigger={triggerRef}
            close={close}
          />,
          triggerRef.current?.closest(".sc-main") ??
            triggerRef.current?.closest(".sc-app") ??
            document.body,
        )}
    </>
  );
}

interface Placement {
  up: boolean;
  style: React.CSSProperties;
}

const GAP = 8;
const EDGE = 12;
/** A long list keeps one height, so the search field stays put while the results change. */
const LONG_MENU = 500;

function place(el: HTMLElement, home: boolean, long: boolean): Placement {
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vv = window.visualViewport;
  const vh = vv?.height ?? window.innerHeight;
  const vTop = vv?.offsetTop ?? 0;
  if (long && vw < 700) {
    // On phones a long list rises from the bottom edge, in reach of a thumb and above the keyboard.
    return {
      up: true,
      style: {
        left: EDGE,
        width: vw - EDGE * 2,
        bottom: Math.max(EDGE, window.innerHeight - vTop - vh + EDGE),
        height: Math.min(640, vh - 2 * EDGE),
      },
    };
  }
  const width = Math.min(long ? 468 : 404, vw - EDGE * 2);
  const left = Math.max(EDGE, Math.min(rect.left, vw - width - EDGE));
  const below = vTop + vh - rect.bottom;
  const above = rect.top - vTop;
  const up = long
    ? above > below
    : home
      ? below < 270 && above > below
      : above >= 190 || above >= below;
  const room = Math.max(170, (up ? above : below) - 20);
  return {
    up,
    style: {
      left,
      width,
      ...(up
        ? { bottom: Math.max(EDGE, window.innerHeight - rect.top + GAP) }
        : { top: Math.max(EDGE, rect.bottom + GAP) }),
      ...(long ? { height: Math.min(LONG_MENU, room) } : { maxHeight: room }),
    },
  };
}

function ModelMenu({
  id,
  chat,
  nav,
  home,
  trigger,
  close,
}: {
  id: string;
  chat: ChatController;
  nav: Navigation;
  home: boolean;
  trigger: React.RefObject<HTMLButtonElement | null>;
  close: (returnFocus?: boolean) => void;
}) {
  const choices = useModelChoices(chat);
  const filter = useModelFilter(choices);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const { channel } = chat.current;
  const long = filter.searchable;
  const pending = channel ? choices.find((choice) => choice.key === pendingKey) : undefined;
  const hasAbliterated = filter.groups.some((group) =>
    group.rows.some((choice) => choice.model.abliterated),
  );

  useLayoutEffect(() => {
    const update = () => {
      if (trigger.current) setPlacement(place(trigger.current, home, long));
    };
    const onScroll = (e: Event) => {
      // Scrolling the list itself moves nothing else.
      if (!menu.current?.contains(e.target as Node)) update();
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", onScroll, true);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", onScroll, true);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [trigger, home, long]);

  // Escape clears a search first. The listener reads the latest query.
  const escape = useRef(() => {});
  escape.current = () => {
    if (long && filter.query) {
      filter.setQuery("");
      search.current?.focus();
    } else close(true);
  };
  useEffect(() => {
    const inside = (target: EventTarget | null) =>
      menu.current?.contains(target as Node | null) ||
      trigger.current?.contains(target as Node | null);
    const onPointerDown = (e: PointerEvent) => {
      if (e.target && !inside(e.target)) close(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      escape.current();
    };
    const onFocusIn = (e: FocusEvent) => {
      if (e.target && !inside(e.target)) close(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [trigger, close]);

  const placed = !!placement;
  useReveal(list, filter, `${placed} ${pendingKey}`);

  // Put the cursor where people will want it: in the search field when there is a keyboard, on the
  // current model when a touch would raise one.
  useLayoutEffect(() => {
    if (!placed) return;
    const row = list.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    const frame = requestAnimationFrame(() => {
      const typing = long && matchMedia("(pointer: fine)").matches;
      (typing ? search.current : row)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [placed, long]);

  const latest = useRef({ chat, close });
  latest.current = { chat, close };
  const pick = useCallback((choice: ModelChoice) => {
    const { chat, close } = latest.current;
    if (chat.busy) return;
    if (!chat.current.channel) {
      pickModel(chat, choice);
      close(true);
    } else if (choice.selected) close(true);
    else setPendingKey((prev) => (prev === choice.key ? null : choice.key));
  }, []);

  function startWith(choice: ModelChoice, branch: boolean) {
    switchModel(chat, choice, branch);
    close(false);
    nav.go("stream");
  }

  if (!placement) return null;
  return (
    <div
      ref={menu}
      className={`sc-model-dropdown sc-model-menu${placement.up ? " is-up" : " is-down"}${long ? " is-long" : ""}`}
      style={placement.style}
      onKeyDown={(e) => {
        // The menu sits at the end of the page, so Tab would leave the page from its last control.
        const stops = menu.current?.querySelectorAll('input, button:not(:disabled, [tabindex="-1"])');
        if (e.key === "Tab" && e.target === stops?.[e.shiftKey ? 0 : stops.length - 1]) {
          e.preventDefault();
          close(true);
        } else
          listKeys(e, menu.current, long ? search.current : null, {
            also: ", .sc-menu-action, .sc-menu-handoff button:not(:disabled)",
          });
      }}
    >
      {long && <ModelSearch filter={filter} input={search} onEnter={pick} />}
      <div id={id} role="menu" aria-label="Choose model" className="sc-menu-body">
        <div ref={list} className="sc-menu-list">
          <ModelGroups
            filter={filter}
            role="menuitemradio"
            dense={long}
            pendingKey={pending?.key}
            disabled={chat.busy}
            onPick={pick}
          />
        </div>
        {hasAbliterated && (
          <p className="sc-menu-note" role="note">
            <strong>Abliterated:</strong> trained not to refuse, so check its answers.
          </p>
        )}
        {channel && pending && (
          <div className="sc-menu-handoff" role="region" aria-label="Switch model for new chat">
            <p>
              This chat’s deposit is locked to {chat.activeModel.shortName}. Start another chat with{" "}
              <strong>{pending.model.shortName}</strong>?
            </p>
            <div className="sc-row">
              <button
                type="button"
                className="sc-primary"
                disabled={chat.busy}
                onClick={() => startWith(pending, false)}
              >
                New chat
                <Icon name="compose" size={15} />
              </button>
              {chat.current.turns.length > 0 && (
                <button
                  type="button"
                  className="sc-button"
                  disabled={chat.busy}
                  onClick={() => startWith(pending, true)}
                >
                  Branch thread
                  <Icon name="branch" size={15} />
                </button>
              )}
            </div>
          </div>
        )}
        <button
          type="button"
          role="menuitem"
          className="sc-menu-action"
          onClick={() => {
            close(false);
            nav.show("model");
          }}
        >
          <Icon name="tune" size={16} />
          <span>Model details &amp; endpoints</span>
          <Icon name="down" size={13} className="sc-next" />
        </button>
      </div>
    </div>
  );
}
