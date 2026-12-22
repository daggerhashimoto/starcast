import { useId, useRef, useState, type ReactNode } from "react";
import { priceLabel } from "../../config/labels";
import { describeRelayModel } from "../../config/models";
import type { ChatController } from "../../lib/useChats";
import { Sheet } from "../Controls";
import { Icon, type IconName } from "../Icon";
import { Keys } from "./Keys";
import type { Navigation } from "./navigation";

const groups = ["Chats", "This chat", "Models", "Money", "Explore"] as const;

interface Command {
  id: string;
  group: (typeof groups)[number];
  label: string;
  icon: IconName;
  run: () => void;
  keys?: ReactNode;
  /** Other words people type for this action. */
  terms?: string;
  /** What this model charges. */
  price?: string;
  /** One of many alternatives: listed only when the search names it. */
  onlyNamed?: boolean;
}

// Every model row says "Switch to" or "New chat with". Only the model's own words can bring one up.
const inEveryModelRow = new Set(["switch", "to", "new", "chat", "with"]);

/** Lower is better. The label beats the hidden terms, and a match at the start of a word beats one inside it. */
function rank({ label, terms = "", onlyNamed }: Command, words: string[]): number | undefined {
  const name = label.toLowerCase();
  const query = words.join(" ");
  const starts = (text: string, word: string) => ` ${text}`.includes(` ${word}`);
  if (onlyNamed) {
    const naming = words.filter((word) => !inEveryModelRow.has(word));
    if (naming.join("").length < 2 || !naming.every((word) => terms.includes(word)))
      return undefined;
  }
  if (name.startsWith(query)) return name === query ? 0 : 1;
  if (words.every((word) => starts(name, word))) return 2;
  if (words.every((word) => starts(name, word) || starts(terms, word))) return 3;
  if (words.every((word) => name.includes(word) || terms.includes(word))) return 4;
  return undefined;
}

function modelCommands(chat: ChatController, nav: Navigation): Command[] {
  const { channel } = chat.current;
  // A payment channel is locked to one model, so another model always starts its own chat.
  const label = (name: string) => (channel ? `New chat with ${name}` : `Switch to ${name}`);
  const showRelayCatalog = chat.isRelay && chat.relayModels.length > 0 && !!chat.info;
  const relays = showRelayCatalog
    ? chat.relayModels
        .filter((spec) => spec.id !== chat.selectedRelayModel)
        .map((spec): Command => {
          const model = describeRelayModel(spec, chat.info!);
          const price = spec.price_per_token_stroops;
          return {
            id: "relay-" + spec.id,
            group: "Models",
            label: label(model.name),
            icon: "model",
            terms: `${model.name} ${spec.id} ${spec.provider ?? ""}`.toLowerCase(),
            price: price && Number.isSafeInteger(price) && price > 0 ? priceLabel(BigInt(price)) : "",
            onlyNamed: true,
            run: () => {
              if (channel) {
                chat.newChatWithRelayModel(spec.id);
                nav.go("stream");
              } else {
                chat.selectRelayModel(spec.id);
                nav.show(null);
              }
            },
          };
        })
    : [];
  const others = chat.modelOptions
    .filter(
      (option) =>
        !option.selected && (!showRelayCatalog || option.workerUrl !== chat.activeWorkerUrl),
    )
    .map(
      (option): Command => ({
        id: "model-" + option.slot,
        group: "Models",
        label: label(option.descriptor.name),
        icon: "model",
        terms:
          `model switch slot ${option.slot} ${option.descriptor.modelId} ${option.descriptor.badge}`.toLowerCase(),
        price: option.priceStroops ? priceLabel(option.priceStroops, option.money) : "",
        run: () => {
          if (channel) {
            chat.newChatWithModel(option.slot);
            nav.go("stream");
          } else {
            chat.selectModel(option.slot);
            nav.show(null);
          }
        },
      }),
    );
  return [...others, ...relays];
}

function allCommands(chat: ChatController, nav: Navigation): Command[] {
  const { channel } = chat.current;
  const list: (Command | false | undefined)[] = [
    {
      id: "search",
      group: "Chats",
      label: "Search chats",
      icon: "search",
      terms: "history find",
      keys: <Keys letter="K" />,
      run: nav.searchChats,
    },
    !chat.busy && {
      id: "new",
      group: "Chats",
      label: "New chat",
      icon: "compose",
      terms: "start conversation",
      keys: <Keys letter="O" shift />,
      run: nav.newChat,
    },
    !!nav.togglePin && {
      id: "pin",
      group: "Chats",
      label: nav.pinned ? "Collapse sidebar" : "Pin sidebar",
      icon: "sidebar",
      terms: "chats hide show",
      run: nav.togglePin,
    },
    !!channel && {
      id: "channel",
      group: "This chat",
      label: "Payment channel",
      icon: "channel",
      terms: "deposit balance",
      run: () => nav.show("channel"),
    },
    !!channel &&
      chat.open &&
      !chat.busy &&
      !chat.current.recovery && {
        id: "topup",
        group: "This chat",
        label: chat.current.syncPending ? "Sync balance" : "Review top-up",
        icon: "plus",
        terms: "add money deposit",
        run: () => nav.show("topup"),
      },
    !!channel &&
      chat.open &&
      !chat.busy &&
      !chat.current.recovery &&
      chat.canSettle && {
        id: "settle",
        group: "This chat",
        label: chat.tampered ? "Review dispute" : "Review settlement",
        icon: "proof",
        terms: "settle close refund money back",
        run: () => nav.show("settle"),
      },
    !channel &&
      !!chat.tampered &&
      !chat.busy && {
        id: "dispute",
        group: "This chat",
        label: "Review dispute",
        icon: "proof",
        terms: "mismatch refund money back",
        run: () => nav.show("settle"),
      },
    {
      id: "settings",
      group: "This chat",
      label: "Chat settings",
      icon: "tune",
      terms: "tokens budget reply limit system prompt dispute test",
      run: () => nav.show("settings"),
    },
    {
      id: "model",
      group: "Models",
      label: "Model and provider",
      icon: "model",
      terms: "pricing switch to another slot qwen abliterated",
      run: () => nav.show("model"),
    },
    ...(chat.busy ? [] : modelCommands(chat, nav)),
    chat.vault.enabled && {
      id: "vault",
      group: "Money",
      label: "Starcast Vault",
      icon: "credits",
      terms: "balance fund top up withdraw exit lease",
      run: () => nav.show("vault"),
    },
    {
      id: "wallet",
      group: "Money",
      label: "Wallet",
      icon: "wallet",
      terms: "freighter balance",
      run: () => nav.show("wallet"),
    },
    {
      id: "activity",
      group: "Money",
      label: "Activity",
      icon: "ledger",
      terms: "transactions",
      run: () => nav.show("activity"),
    },
    {
      id: "orbit",
      group: "Explore",
      label: "Orbit menu",
      icon: "orbit",
      run: () => nav.show("orbit"),
    },
    {
      id: "benchmarks",
      group: "Explore",
      label: "Benchmarks",
      icon: "benchmarks",
      run: () => nav.go("benchmarks"),
    },
    {
      id: "record",
      group: "Explore",
      label: "Example settlement",
      icon: "proof",
      terms: "proof",
      run: () => nav.go("record"),
    },
    {
      id: "privacy",
      group: "Explore",
      label: "Privacy and data",
      icon: "guard",
      terms: "save storage history",
      run: () => nav.show("privacy"),
    },
    {
      id: "config",
      group: "Explore",
      label: "Provider and contracts",
      icon: "network",
      terms: "connection network",
      run: () => nav.show("config"),
    },
  ];
  return list.filter((command): command is Command => !!command);
}

export function Commands({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const commands = allCommands(chat, nav);
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = words.length
    ? commands
        .map((command) => ({ command, score: rank(command, words) }))
        .filter((hit): hit is { command: Command; score: number } => hit.score !== undefined)
        .sort((a, b) => a.score - b.score)
        .map((hit) => hit.command)
    : groups.flatMap((name) => commands.filter((c) => c.group === name && !c.onlyNamed));
  const selected = Math.min(active, results.length - 1);
  function move(next: number) {
    if (!results.length) return;
    const index = (next + results.length) % results.length;
    setActive(index);
    const option = document.getElementById(`${id}-${index}`);
    // The first row brings its heading back into view with it.
    if (index === 0) list.current?.scrollTo({ top: 0 });
    else option?.scrollIntoView({ block: "nearest" });
  }
  const row = (command: Command) => {
    const index = results.indexOf(command);
    return (
      <button
        type="button"
        role="option"
        id={`${id}-${index}`}
        key={command.id}
        aria-selected={index === selected}
        tabIndex={-1}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse") setActive(index);
        }}
        onClick={command.run}
      >
        <Icon name={command.icon} size={18} />
        <span>{command.label}</span>
        {command.price && <small>{command.price}</small>}
        {command.keys}
      </button>
    );
  };
  return (
    <Sheet
      compact
      title="Commands"
      className="sc-commands"
      icon="commands"
      onClose={() => nav.show(null)}
    >
      <label className="sc-search">
        <Icon name="search" size={18} />
        <input
          role="combobox"
          type="search"
          placeholder="Find an action"
          aria-label="Find an action"
          aria-controls={id}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-activedescendant={selected < 0 ? undefined : `${id}-${selected}`}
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
        <Keys letter="K" shift />
      </label>
      <div ref={list} id={id} role="listbox" aria-label="Actions" className="sc-command-list">
        {words.length
          ? results.map(row)
          : groups.map((name, i) => {
              const items = results.filter((command) => command.group === name);
              return (
                items.length > 0 && (
                  <div key={name} role="group" aria-labelledby={`${id}-group-${i}`}>
                    <h3 id={`${id}-group-${i}`} role="presentation">
                      {name}
                    </h3>
                    {items.map(row)}
                  </div>
                )
              );
            })}
      </div>
      {!results.length && (
        <p role="status">
          No matching actions. Try “wallet”, “model” or “settings”.
        </p>
      )}
    </Sheet>
  );
}
