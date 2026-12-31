import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { DirectoryHook, FreeRelayHook, V2ChatHook } from "../hooks/index.js";
import { proxyCommand } from "./commands.js";
import { developerPort } from "../lib/selection.js";
import { restrictions } from "../lib/market.js";
import type { ActivityTab, View } from "../lib/navigation.js";
import { hasTeeLink } from "./fleet.js";
import { freeChoices } from "./relayWords.js";
import { gpuName, gpuSpecs, number, providerSource, shorten } from "./format.js";
import { fuzzyScore } from "./fuzzy.js";
import { Icon, type IconName } from "./StarcastIcon.js";
import { isUncensoredOffering, UncensoredBadge } from "./RelayModels.js";
import { Encryption, RelayBadge, useModal } from "./ui.js";

interface Command {
  id: string;
  group: (typeof groups)[number];
  label: string;
  seller?: string;
  /** Also found by these. */
  keywords?: string;
  icon: IconName;
  detail?: ReactNode;
  isCurrent?: boolean;
  /** What happens to the messages of the chat if this takes it over. */
  handoff?: string;
  /** The palette stays open if this returns something to say. */
  run: () => void | Promise<string>;
}

const groups = ["Go to", "Actions", "Activity sections", "Switch model", "Chats"] as const;

export const shortcutKeys = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘K" : "Ctrl K";

interface CommandPaletteProps {
  chat: V2ChatHook;
  relay: FreeRelayHook;
  directory: DirectoryHook;
  light: boolean;
  onClose: () => void;
  navigate: (view: View | `activity/${ActivityTab}`) => void;
  openVault: () => void;
  openReceipts: () => void;
  toggleTheme: () => void;
}

export function CommandPalette({
  chat, relay, directory, light, onClose, navigate, openVault, openReceipts, toggleTheme,
}: CommandPaletteProps) {
  const ref = useModal();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [status, setStatus] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const term = query.trim().toLowerCase();

  const commands: Command[] = [
    ...directory.offerings.filter(item => !directory.error && !restrictions(item, { encrypted: chat.requireE2ee }, Date.now()).length).map((item): Command => ({
      id: `model:${item.id}`,
      group: "Switch model",
      label: item.offering.service_id,
      seller: item.sellerAddress,
      keywords: `${item.sellerAddress} ${item.sellerPk} ${item.offering.aliases.join(" ")} ${gpuName(item)} ${gpuSpecs(item)} ${hasTeeLink(item) ? "tee" : ""} ${isUncensoredOffering(item.offering) ? "uncensored abliterated" : ""}`,
      icon: "model",
      isCurrent: item.id === chat.selectedOffering?.id,
      handoff: "Switching sellers starts a new chat. Your earlier messages stay here.",
      detail: (
        <>
          {isUncensoredOffering(item.offering) && <UncensoredBadge />}
          {(item.offering.hardware_hint || providerSource(item)) && <span className="command-hardware">{gpuName(item)}</span>}
          <Encryption active={item.supportsE2ee} />
        </>
      ),
      run: () => {
        if (restrictions(item, { encrypted: chat.requireE2ee }, Date.now()).length) {
          void directory.refresh();
          return Promise.resolve("That offer is no longer available. Choose another seller.");
        }
        if (item.id !== chat.selectedOffering?.id) chat.selectModel(item.id);
        return navigate("chat");
      },
    })),
    ...freeChoices(relay).map((model): Command => {
      const allowance = relay.allowance(model);
      return {
        id: `model:${model.id}`,
        group: "Switch model",
        label: model.name,
        keywords: `${model.model} free relay no wallet ${model.canSearch ? "web search" : ""} ${model.isUncensored ? "uncensored abliterated" : ""}`,
        icon: "relay",
        isCurrent: model.id === chat.relayModel?.id,
        handoff: "Free replies start a separate chat.",
        detail: (
          <>
            {model.isUncensored && <UncensoredBadge />}
            <span className="command-hardware">{allowance ? `${number(allowance.dailyTurns)} a day` : "Needs a wallet"}</span>
            <RelayBadge />
          </>
        ),
        run: () => { if (model.id !== chat.relayModel?.id) chat.selectModel(model.id); navigate("chat"); },
      };
    }),
    { id: "chat", group: "Go to", label: "Chat", icon: "stream", run: () => navigate("chat") },
    { id: "models", group: "Go to", label: "Market", keywords: "models gpu sellers prices", icon: "model", run: () => navigate("market") },
    { id: "points", group: "Go to", label: "Points", keywords: "leaderboard rankings buyers sellers wallet week epoch audit", icon: "gem", run: () => navigate("points") },
    { id: "sell", group: "Go to", label: "Sell", keywords: "capacity gpu seller node earnings", icon: "orbit", run: () => navigate("sell") },
    { id: "connect", group: "Go to", label: "Developers", keywords: "connect your tools cursor codex claude sdk proxy", icon: "commands", run: () => navigate("developers") },
    { id: "activity", group: "Go to", label: "Activity", keywords: "requests receipts evidence bills", icon: "ledger", run: () => navigate("activity") },
    { id: "channels", group: "Activity sections", label: "Channels", keywords: "locked settle reclaim refund", icon: "voucher", run: () => navigate("activity/channels") },
    { id: "payouts", group: "Activity sections", label: "Payouts", keywords: "seller fees earnings", icon: "wallet", run: () => navigate("activity/seller") },
    { id: "network", group: "Activity sections", label: "Network", keywords: "settlements totals usage", icon: "network", run: () => navigate("activity/network") },
    { id: "new", group: "Actions", label: "New chat", icon: "compose", run: () => { chat.newChat(); navigate("chat"); } },
    { id: "vault", group: "Actions", label: "Open wallet", keywords: "vault deposit withdraw balance usdc", icon: "wallet", run: openVault },
    { id: "receipts", group: "Actions", label: "Open receipts", keywords: "channels settle reclaim", icon: "voucher", run: openReceipts },
    {
      id: "theme", group: "Actions", label: light ? "Use the dark theme" : "Use the light theme", keywords: "toggle",
      icon: light ? "night" : "day", run: toggleTheme,
    },
    {
      id: "e2ee", group: "Actions", label: "Require encryption", keywords: "toggle e2ee private plaintext",
      icon: "tune", detail: `${chat.requireE2ee ? "On" : "Off"}${chat.usesRelay ? ", paid offers only" : ""}`,
      run: () => chat.setRequireE2ee(!chat.requireE2ee),
    },
    {
      id: "proxy", group: "Actions", label: "Copy the proxy command", keywords: "cli terminal agent", icon: "commands",
      run: async () => {
        const { port } = developerPort.getSnapshot();
        if (port === null) return "Enter a valid local port in Developers before copying.";
        try {
          await navigator.clipboard.writeText(proxyCommand(port));
          return "Copied. Run it in the folder with your downloaded profile.";
        } catch { return "Clipboard access is blocked. You can find the command in Developers."; }
      },
    },
    // Keep conversation titles out of the palette until someone searches for one.
    ...chat.chats.filter(thread => term && thread.title.toLowerCase().includes(term)).map((thread): Command => ({
      id: `chat:${thread.id}`, group: "Chats", label: thread.title, icon: "chat", isCurrent: thread.id === chat.activeChatId,
      run: () => { chat.selectChat(thread.id); navigate("chat"); },
    })),
  ];
  const scored = commands.flatMap(command => {
    const score = fuzzyScore(query, `${command.label} ${command.keywords ?? ""} ${command.group}`);
    return score === null ? [] : [{ command, score }];
  });
  // Without a query everything scores the same, and the order above stays.
  const shown = groups
    .map(group => ({ group, found: scored.filter(({ command }) => command.group === group).sort((a, b) => b.score - a.score) }))
    .filter(({ found }) => found.length > 0)
    .sort((a, b) => b.found[0]!.score - a.found[0]!.score)
    .map(({ group, found }) => ({ group, commands: found.map(({ command }) => command) }));
  const flat = shown.flatMap(({ commands: some }) => some);
  const current = flat[Math.min(active, flat.length - 1)];
  const handoff = current && !current.isCurrent && chat.messages.length > 0 ? current.handoff : undefined;
  const optionId = (command: Command) => `${listId}-${flat.indexOf(command)}`;

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  async function run(command: Command) {
    const said = command.run();
    if (said) setStatus(await said);
    else onClose();
  }
  function onKeyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && flat.length) {
      event.preventDefault();
      setActive((Math.min(active, flat.length - 1) + step + flat.length) % flat.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (current) void run(current);
    }
  }

  return (
    <dialog ref={ref} className="palette" aria-label="Command palette" onCancel={onClose}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="palette-body">
        <div className="palette-search">
          <Icon name="search" size={18} />
          <input type="text" role="combobox" aria-label="Search commands" aria-expanded aria-controls={listId}
            aria-activedescendant={current && optionId(current)} autoComplete="off" spellCheck={false} autoFocus
            placeholder="Chats, models, actions" value={query} onKeyDown={onKeyDown}
            onChange={event => { setQuery(event.target.value); setActive(0); setStatus(""); }} />
          <button type="button" className="icon-btn" aria-label="Close command palette" onClick={onClose}>
            <kbd>Esc</kbd><Icon name="close" size={16} />
          </button>
        </div>
        <div className="palette-list" role="listbox" id={listId} aria-label="Commands" ref={list}>
          {shown.map(({ group, commands: some }) => (
            <div role="group" aria-label={group} key={group}>
              <div className="palette-group" aria-hidden="true">{group}</div>
              {some.map(command => (
                <div role="option" key={command.id} id={optionId(command)} aria-selected={command === current}
                  className="palette-option" data-model={group === "Switch model"} onClick={() => void run(command)}
                  onPointerMove={() => setActive(flat.indexOf(command))}>
                  <Icon name={command.icon} size={17} />
                  <span className="palette-label">{command.label}
                    {command.seller && <small title={command.seller}>Seller {shorten(command.seller)}</small>}
                  </span>
                  {command.isCurrent && <Icon name="check" size={14} className="positive" label="In use" />}
                  {command.detail && <span className="palette-detail">{command.detail}</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
        {flat.length === 0 && <p className="palette-empty">Nothing matches “{query}”.</p>}
        {/* Always there for screen readers, which only read out what changes in it. */}
        <div className={status || handoff ? "palette-foot" : "sr-only"}>
          <span role="status">{status}</span>
          {!status && handoff && <span>{handoff}</span>}
        </div>
      </div>
    </dialog>
  );
}
