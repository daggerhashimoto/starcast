import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatStroopsToXlm as xlm } from "../../config/contracts";
import type { ChatController, ModelOption } from "../../lib/useChats";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";

interface ModelDropdownProps {
  chat: ChatController;
  nav: Navigation;
  home?: boolean;
  offline?: boolean;
  compactIcon?: boolean;
}

interface Placement {
  left: number;
  width: number;
  maxHeight: number;
  openUp: boolean;
  top?: number;
  bottom?: number;
}

export function ModelDropdown({
  chat,
  nav,
  home = false,
  offline,
  compactIcon = false,
}: ModelDropdownProps) {
  const [open, setOpen] = useState(false);
  const [pendingSlot, setPendingSlot] = useState<number | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const { channel } = chat.current;
  const pendingOption =
    pendingSlot !== null ? (chat.modelOptions.find((m) => m.slot === pendingSlot) ?? null) : null;

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    setPendingSlot(null);
    if (returnFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const updatePlacement = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vv = window.visualViewport;
    const vh = vv?.height ?? window.innerHeight;
    const vTop = vv?.offsetTop ?? 0;
    const width = Math.min(404, vw - 24);
    const left = Math.max(12, Math.min(rect.left, vw - width - 12));
    const spaceBelow = vTop + vh - rect.bottom;
    const spaceAbove = rect.top - vTop;
    const openUp = !home
      ? spaceAbove >= 190 || spaceAbove >= spaceBelow
      : spaceBelow < 270 && spaceAbove > spaceBelow;
    if (openUp) {
      setPlacement({
        left,
        width,
        openUp: true,
        bottom: Math.max(12, window.innerHeight - rect.top + 8),
        maxHeight: Math.max(170, spaceAbove - 20),
      });
    } else {
      setPlacement({
        left,
        width,
        openUp: false,
        top: Math.max(12, rect.bottom + 8),
        maxHeight: Math.max(170, spaceBelow - 20),
      });
    }
  }, [home]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePlacement();
    const onResizeOrScroll = () => updatePlacement();
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    window.visualViewport?.addEventListener("resize", onResizeOrScroll);
    return () => {
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
      window.visualViewport?.removeEventListener("resize", onResizeOrScroll);
    };
  }, [open, updatePlacement]);

  useEffect(() => {
    if (!open) return;
    if (nav.panel || chat.busy) {
      close(false);
    }
  }, [open, nav.panel, chat.busy, close]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const selected = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      );
      selected?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  function handleOptionSelect(option: ModelOption) {
    if (chat.busy) return;
    if (!channel) {
      chat.selectModel(option.slot);
      close(true);
      return;
    }
    if (option.boundToChannel) {
      close(true);
      return;
    }
    setPendingSlot((prev) => (prev === option.slot ? null : option.slot));
  }

  function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    if (!items.length) return;
    e.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Home") {
      items[0].focus();
    } else if (e.key === "End") {
      items[items.length - 1].focus();
    } else {
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = index < 0 ? 0 : (index + delta + items.length) % items.length;
      items[next].focus();
    }
  }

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
            ? `Gateway is serving ${chat.slotMismatch.name} (Slot #${chat.slotMismatch.slot}) · Switch model`
            : offline
              ? `${chat.activeModel.name} offline · Switch model`
              : `${chat.activeModel.name} · Switch model`
        }
        onClick={() => {
          if (open) close(false);
          else {
            setPendingSlot(null);
            setOpen(true);
          }
        }}
      >
        {!compactIcon && <Icon name="model" size={19} />}
        <span className="sc-model-name">{chat.activeModel.shortName}</span>
        {(!home || offline) && (
          <small className={offline || chat.slotMismatch ? "sc-offline" : undefined}>
            {chat.slotMismatch ? (
              `Slot #${chat.slotMismatch.slot}`
            ) : offline ? (
              "Offline"
            ) : chat.checking ? (
              "Checking"
            ) : /abliterat/i.test(chat.activeModel.badge) ? (
              <>
                <span className="sc-desktop-only">Abliterated</span>
                <span className="sc-phone-only">Abl</span>
              </>
            ) : chat.activeModel.slot === 3 ? (
              "MoE"
            ) : (
              `Slot #${chat.activeModel.slot}`
            )}
          </small>
        )}
        <Icon name="down" size={13} className="sc-model-caret" />
      </button>

      {open &&
        placement &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label="Choose model"
            className={`sc-model-dropdown${placement.openUp ? " is-up" : " is-down"}`}
            style={{
              left: placement.left + "px",
              width: placement.width + "px",
              maxHeight: placement.maxHeight + "px",
              ...(placement.openUp
                ? { bottom: placement.bottom + "px" }
                : { top: placement.top + "px" }),
            }}
            onKeyDown={handleMenuKeyDown}
          >
            <div className="sc-dropdown-models">
              {chat.modelOptions.map((option) => {
                const isPending = pendingOption?.slot === option.slot;
                return (
                  <button
                    key={option.slot}
                    type="button"
                    role="menuitemradio"
                    className="sc-dropdown-item"
                    aria-checked={option.selected}
                    data-pending={isPending ? "true" : undefined}
                    disabled={chat.busy}
                    onClick={() => handleOptionSelect(option)}
                  >
                    <span className="sc-dropdown-check" aria-hidden="true">
                      {option.selected && <Icon name="check" size={14} />}
                    </span>
                    <span className="sc-dropdown-main">
                      <span className="sc-dropdown-title">
                        <strong>{option.descriptor.name}</strong>
                        <span
                          className={
                            option.boundToChannel ? "sc-model-chip is-bound" : "sc-model-chip"
                          }
                        >
                          {option.boundToChannel
                            ? `Channel · #${option.slot}`
                            : `Slot #${option.slot}`}
                        </span>
                      </span>
                      <span className="sc-dropdown-meta">
                        {option.descriptor.summary} · {option.descriptor.numLayers}L
                      </span>
                    </span>
                    <span className="sc-dropdown-state">
                      <span
                        className={
                          option.status === "ready"
                            ? "sc-model-status is-ready"
                            : option.status === "mismatch"
                              ? "sc-model-status is-warn"
                              : option.status === "offline"
                                ? "sc-model-status is-off"
                                : "sc-model-status"
                        }
                      >
                        <i
                          className={
                            option.status === "ready"
                              ? "sc-led"
                              : option.status === "mismatch"
                                ? "sc-led is-warn"
                                : "sc-led is-off"
                          }
                        />
                        {option.status === "ready"
                          ? option.priceStroops
                            ? `${xlm(option.priceStroops)} XLM`
                            : "Ready"
                          : option.status === "checking"
                            ? "Checking…"
                            : option.status === "mismatch" && option.endpointInfo
                              ? `Slot #${option.endpointInfo.model_slot} live`
                              : "Offline"}
                      </span>
                      {option.hasCustomEndpoint && (
                        <small className="sc-model-endpoint-tag">Custom URL</small>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            {channel && pendingOption && (
              <div
                className="sc-dropdown-handoff"
                role="region"
                aria-label="Switch model for new chat"
              >
                <p>
                  Channel #{String(channel.channelId)} is locked to {chat.activeModel.shortName}.
                  Open a new channel with <strong>{pendingOption.descriptor.shortName}</strong>?
                </p>
                <div className="sc-row">
                  <button
                    type="button"
                    className="sc-primary"
                    disabled={chat.busy}
                    onClick={() => {
                      chat.newChatWithModel(pendingOption.slot);
                      close(false);
                      nav.go("stream");
                    }}
                  >
                    New chat
                    <Icon name="compose" size={14} />
                  </button>
                  {chat.current.turns.length > 0 && (
                    <button
                      type="button"
                      className="sc-button"
                      disabled={chat.busy}
                      onClick={() => {
                        chat.branchWithModel(pendingOption.slot);
                        close(false);
                        nav.go("stream");
                      }}
                    >
                      Branch thread
                      <Icon name="branch" size={14} />
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="sc-dropdown-foot">
              <button
                type="button"
                role="menuitem"
                className="sc-dropdown-action"
                onClick={() => {
                  close(false);
                  nav.show("model");
                }}
              >
                <Icon name="tune" size={14} />
                <span>Model details &amp; endpoints</span>
                <Icon name="down" size={12} className="sc-next" />
              </button>
            </div>
          </div>,
          triggerRef.current?.closest(".sc-main") ??
            triggerRef.current?.closest(".sc-app") ??
            document.body,
        )}
    </>
  );
}
