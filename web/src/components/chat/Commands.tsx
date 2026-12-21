import { useId, useRef, useState } from "react";
import type { ChatController } from "../../lib/useChats";
import { Sheet } from "../Controls";
import { Icon, type IconName } from "../Icon";
import type { Navigation } from "./navigation";

const modifier = /mac|iphone|ipad/i.test(navigator.platform) ? "⌘" : "Ctrl";
export const commandKeys = modifier + " Shift K";

export function shortcut(key: "K" | "O", shift = false) {
  return modifier === "⌘" ? `${shift ? "⇧ " : ""}⌘ ${key}` : `Ctrl ${shift ? "Shift " : ""}${key}`;
}

interface Command {
  label: string;
  icon: IconName;
  run: () => void;
  keys?: string;
  terms?: string;
}

export function Commands({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const commands: Command[] = [
    {
      label: "Search chats",
      icon: "search",
      terms: "history find",
      keys: modifier + " K",
      run: nav.searchChats,
    },
    {
      label: "Chat settings",
      icon: "tune",
      terms: "tokens budget",
      run: () => nav.show("settings"),
    },
    {
      label: "Model and provider",
      icon: "model",
      terms: "pricing switch slot qwen abliterated",
      run: () => nav.show("model"),
    },
    { label: "Wallet", icon: "wallet", terms: "freighter balance", run: () => nav.show("wallet") },
    { label: "Activity", icon: "ledger", terms: "transactions", run: () => nav.show("activity") },
    { label: "Orbit menu", icon: "orbit", run: () => nav.show("orbit") },
    { label: "Benchmarks", icon: "benchmarks", run: () => nav.go("benchmarks") },
    { label: "Example settlement", icon: "proof", terms: "proof", run: () => nav.go("record") },
    {
      label: "Provider and contracts",
      icon: "network",
      terms: "connection network",
      run: () => nav.show("config"),
    },
    {
      label: "Privacy and data",
      icon: "guard",
      terms: "save storage history",
      run: () => nav.show("privacy"),
    },
  ];
  if (!chat.busy) {
    commands.splice(1, 0, {
      label: "New chat",
      icon: "compose",
      keys: modifier + " Shift O",
      run: nav.newChat,
    });
    const modelSwitches: Command[] = chat.modelOptions
      .filter((option) => !option.selected)
      .map((option) => ({
        label: chat.current.channel
          ? `New chat with ${option.descriptor.name} (Slot #${option.slot})`
          : `Switch to ${option.descriptor.name} (Slot #${option.slot})`,
        icon: "model",
        terms: `model switch slot ${option.slot} ${option.descriptor.modelId} ${option.descriptor.badge}`,
        run: () => {
          if (chat.current.channel) {
            chat.newChatWithModel(option.slot);
            nav.go("stream");
          } else {
            chat.selectModel(option.slot);
            nav.show(null);
          }
        },
      }));
    const modelIndex = commands.findIndex((c) => c.label === "Model and provider");
    if (modelIndex >= 0 && modelSwitches.length) {
      commands.splice(modelIndex + 1, 0, ...modelSwitches);
    }
  }
  if (nav.togglePin)
    commands.splice(2, 0, {
      label: nav.pinned ? "Collapse sidebar" : "Pin sidebar",
      icon: "sidebar",
      run: nav.togglePin,
    });
  if (chat.current.channel) {
    commands.splice(2, 0, {
      label: "Payment channel",
      icon: "channel",
      run: () => nav.show("channel"),
    });
    if (chat.open && !chat.busy && !chat.current.recovery) {
      commands.splice(3, 0, {
        label: chat.current.syncPending ? "Sync balance" : "Review top-up",
        icon: "plus",
        run: () => nav.show("topup"),
      });
      if (chat.canSettle)
        commands.splice(4, 0, {
          label: chat.tampered ? "Review dispute" : "Review settlement",
          icon: "proof",
          run: () => nav.show("settle"),
        });
    }
  }
  if (chat.vault.enabled)
    commands.splice(2, 0, {
      label: "Starcast Vault",
      icon: "credits",
      terms: "balance fund top up withdraw exit lease",
      run: () => nav.show("vault"),
    });
  if (!chat.current.channel && chat.tampered && !chat.busy)
    commands.splice(3, 0, {
      label: "Review dispute",
      icon: "proof",
      run: () => nav.show("settle"),
    });
  const results = commands.filter((c) =>
    (c.label + " " + (c.terms ?? "")).toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const selected = Math.min(active, results.length - 1);
  function move(next: number) {
    if (!results.length) return;
    const index = (next + results.length) % results.length;
    setActive(index);
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }
  return (
    <Sheet
      compact
      title="Commands"
      className="sc-commands"
      icon="commands"
      onClose={() => nav.show(null)}
    >
      <label className="sc-search">
        <Icon name="search" size={17} />
        <input
          role="combobox"
          type="search"
          placeholder="Find an action"
          aria-label="Find an action"
          aria-controls={id}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-activedescendant={selected < 0 ? undefined : id + "-" + selected}
          autoComplete="off"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setActive(0);
            if (list.current) list.current.scrollTop = 0;
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              move(selected + (e.key === "ArrowDown" ? 1 : -1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              results[selected]?.run();
            }
          }}
        />
        <kbd className="sc-desktop-only">{commandKeys}</kbd>
      </label>
      <div ref={list} id={id} role="listbox" aria-label="Actions" className="sc-command-list">
        {results.map((c, i) => (
          <button
            type="button"
            role="option"
            id={id + "-" + i}
            key={c.label}
            aria-selected={i === selected}
            tabIndex={-1}
            onPointerMove={(e) => {
              if (e.pointerType === "mouse") setActive(i);
            }}
            onClick={c.run}
          >
            <Icon name={c.icon} size={18} />
            {c.label}
            {c.keys && <kbd>{c.keys}</kbd>}
          </button>
        ))}
      </div>
      {!results.length && <p role="status">No matching actions.</p>}
    </Sheet>
  );
}
