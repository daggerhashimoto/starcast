import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { DirectoryHook, FreeRelayHook, V2ChatHook } from "../hooks/index.js";
import { START_PROXY } from "./commands.js";
import { isTee } from "./fleet.js";
import { gpuName, gpuSpecs, number, rate } from "./format.js";
import { fuzzyScore } from "./fuzzy.js";
import { hasEncrypted, PLAINTEXT_HANDOFF } from "./ModelPicker.js";
import { Icon, type IconName } from "./StarcastIcon.js";
import { Encryption, RelayBadge, useModal } from "./ui.js";

interface Command {
  id: string;
  group: (typeof groups)[number];
  label: string;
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

const groups = ["Switch model", "Go to", "Actions", "Chats"] as const;

export const shortcutKeys = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘K" : "Ctrl K";

interface CommandPaletteProps {
  chat: V2ChatHook;
  relay: FreeRelayHook;
  directory: DirectoryHook;
  light: boolean;
  onClose: () => void;
  navigate: (view: "chat" | "models" | "points" | "connect" | "sell") => void;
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
    ...directory.offerings.filter(item => item.isReachable).map((item): Command => ({
      id: `model:${item.id}`,
      group: "Switch model",
      label: item.offering.service_id,
      keywords: `${item.offering.aliases.join(" ")} ${gpuName(item)} ${gpuSpecs(item)} ${isTee(item) ? "tee" : ""}`,
      icon: "model",
      isCurrent: item.id === chat.selectedOffering?.id,
      handoff: !item.supportsE2ee && hasEncrypted(chat) ? PLAINTEXT_HANDOFF : "The next seller will receive this chat’s earlier messages.",
      detail: (
        <>
          <span className="command-hardware">{gpuName(item)}</span>
          <span className="mono">{rate(item.offering.pricing_nusd.input)} / {rate(item.offering.pricing_nusd.output)}</span>
          <Encryption active={item.supportsE2ee} />
        </>
      ),
      run: () => { chat.selectModel(item.id); navigate("chat"); },
    })),
    ...relay.models.map((model): Command => {
      const allowance = relay.allowance(model);
      return {
        id: `model:${model.id}`,
        group: "Switch model",
        label: model.name,
        keywords: `${model.model} free relay no wallet ${model.canSearch ? "web search" : ""}`,
        icon: "relay",
        isCurrent: model.id === chat.relayModel?.id,
        handoff: "Encrypted messages of this chat stay out of the relay.",
        detail: (
          <>
            <span className="command-hardware">{allowance ? `${number(allowance.dailyTurns)} a day` : "Needs a wallet"}</span>
            <RelayBadge />
          </>
        ),
        run: () => { chat.selectModel(model.id); navigate("chat"); },
      };
    }),
    { id: "chat", group: "Go to", label: "Chat", icon: "stream", run: () => navigate("chat") },
    { id: "models", group: "Go to", label: "Models", keywords: "gpu sellers prices", icon: "model", run: () => navigate("models") },
    { id: "points", group: "Go to", label: "Points", keywords: "leaderboard epoch", icon: "benchmarks", run: () => navigate("points") },
    { id: "connect", group: "Go to", label: "Connect your tools", keywords: "cursor codex claude sdk proxy", icon: "commands", run: () => navigate("connect") },
    { id: "sell", group: "Go to", label: "Sell your GPU", keywords: "seller node earnings", icon: "orbit", run: () => navigate("sell") },
    { id: "new", group: "Actions", label: "New chat", icon: "compose", run: () => { chat.newChat(); navigate("chat"); } },
    { id: "vault", group: "Actions", label: "Open wallet", keywords: "vault deposit withdraw balance usdc", icon: "wallet", run: openVault },
    { id: "receipts", group: "Actions", label: "Open receipts", keywords: "channels settle reclaim", icon: "voucher", run: openReceipts },
    {
      id: "theme", group: "Actions", label: light ? "Use the dark theme" : "Use the light theme", keywords: "toggle",
      icon: light ? "night" : "day", run: toggleTheme,
    },
    {
      id: "e2ee", group: "Actions", label: "Require encryption", keywords: "toggle e2ee private plaintext",
      icon: chat.requireE2ee ? "guard" : "exposed", detail: `${chat.requireE2ee ? "On" : "Off"}${chat.usesRelay ? ", paid GPUs only" : ""}`,
      run: () => chat.setRequireE2ee(!chat.requireE2ee),
    },
    {
      id: "proxy", group: "Actions", label: "Copy the proxy command", keywords: "cli terminal agent", icon: "commands",
      run: () => navigator.clipboard.writeText(START_PROXY).then(
        () => "Copied. Build the CLI first, as shown in Connect & sell.",
        () => "Clipboard access is blocked. You can find the command in Connect & sell.",
      ),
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
        <label className="palette-search">
          <Icon name="search" size={18} />
          <input type="text" role="combobox" aria-label="Search commands" aria-expanded aria-controls={listId}
            aria-activedescendant={current && optionId(current)} autoComplete="off" spellCheck={false} autoFocus
            placeholder="Search chats, models, actions" value={query} onKeyDown={onKeyDown}
            onChange={event => { setQuery(event.target.value); setActive(0); setStatus(""); }} />
          <kbd>Esc</kbd>
        </label>
        <div className="palette-list" role="listbox" id={listId} aria-label="Commands" ref={list}>
          {shown.map(({ group, commands: some }) => (
            <div role="group" aria-label={group} key={group}>
              <div className="palette-group" aria-hidden="true">{group}</div>
              {some.map(command => (
                <div role="option" key={command.id} id={optionId(command)} aria-selected={command === current}
                  className="palette-option" onClick={() => void run(command)}
                  onPointerMove={() => setActive(flat.indexOf(command))}>
                  <Icon name={command.icon} size={17} />
                  <span className="palette-label">{command.label}</span>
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
