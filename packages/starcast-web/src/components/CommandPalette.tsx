import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  Boxes, ChartNoAxesColumn, Check, Cpu, LockKeyhole, LockKeyholeOpen, type LucideIcon, MessageSquare, Moon, Plug, Plus,
  ReceiptText, Search, Sun, Terminal, Vault,
} from "lucide-react";
import type { DirectoryHook, V2ChatHook } from "../hooks/index.js";
import { START_PROXY } from "./commands.js";
import { isTee } from "./fleet.js";
import { gpuName, gpuSpecs, rate } from "./format.js";
import { fuzzyScore } from "./fuzzy.js";
import { Encryption, useModal } from "./ui.js";

interface Command {
  id: string;
  group: "Switch Model" | "Navigate" | "Actions";
  label: string;
  /** Also found by these. */
  keywords?: string;
  Icon: LucideIcon;
  detail?: ReactNode;
  isCurrent?: boolean;
  /** The palette stays open if this returns something to say. */
  run: () => void | Promise<string>;
}

const groups = ["Switch Model", "Navigate", "Actions"] as const;

export const shortcutKeys = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘K" : "Ctrl K";

interface CommandPaletteProps {
  chat: V2ChatHook;
  directory: DirectoryHook;
  light: boolean;
  onClose: () => void;
  navigate: (view: "chat" | "models" | "points" | "connect") => void;
  openVault: () => void;
  openReceipts: () => void;
  toggleTheme: () => void;
}

export function CommandPalette({
  chat, directory, light, onClose, navigate, openVault, openReceipts, toggleTheme,
}: CommandPaletteProps) {
  const ref = useModal();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [status, setStatus] = useState("");
  const list = useRef<HTMLDivElement>(null);

  const commands: Command[] = [
    ...directory.offerings.filter(item => item.isReachable).map((item): Command => ({
      id: `model:${item.id}`,
      group: "Switch Model",
      label: item.offering.service_id,
      keywords: `${item.offering.aliases.join(" ")} ${gpuName(item)} ${gpuSpecs(item)} ${isTee(item) ? "tee" : ""}`,
      Icon: Cpu,
      isCurrent: item.id === chat.selectedOffering?.id,
      detail: (
        <>
          <span className="command-hardware">{gpuName(item)}</span>
          <span className="mono">{rate(item.offering.pricing_nusd.input)} / {rate(item.offering.pricing_nusd.output)}</span>
          <Encryption active={item.supportsE2ee} />
        </>
      ),
      run: () => { chat.selectModel(item.id); navigate("chat"); },
    })),
    { id: "chat", group: "Navigate", label: "Chat", Icon: MessageSquare, run: () => navigate("chat") },
    { id: "models", group: "Navigate", label: "Models Observatory", keywords: "gpu sellers prices", Icon: Boxes, run: () => navigate("models") },
    { id: "points", group: "Navigate", label: "Points Explorer", keywords: "leaderboard epoch", Icon: ChartNoAxesColumn, run: () => navigate("points") },
    { id: "connect", group: "Navigate", label: "Connect & Sell", keywords: "cursor codex claude sdk gpu earnings", Icon: Plug, run: () => navigate("connect") },
    { id: "new", group: "Actions", label: "New Chat", Icon: Plus, run: () => { chat.newChat(); navigate("chat"); } },
    { id: "vault", group: "Actions", label: "Open Vault & Wallet", keywords: "deposit withdraw balance usdc", Icon: Vault, run: openVault },
    { id: "receipts", group: "Actions", label: "Open Receipts & Settlement", keywords: "channels settle reclaim", Icon: ReceiptText, run: openReceipts },
    {
      id: "theme", group: "Actions", label: "Toggle Dark/Light Theme", Icon: light ? Moon : Sun,
      detail: light ? "Light" : "Dark", run: toggleTheme,
    },
    {
      id: "e2ee", group: "Actions", label: "Toggle Require E2EE", keywords: "encryption private plaintext",
      Icon: chat.requireE2ee ? LockKeyhole : LockKeyholeOpen, detail: chat.requireE2ee ? "On" : "Off",
      run: () => chat.setRequireE2ee(!chat.requireE2ee),
    },
    {
      id: "proxy", group: "Actions", label: "Copy Local E2EE Proxy Command", keywords: "cli terminal agent", Icon: Terminal,
      run: () => navigator.clipboard.writeText(START_PROXY).then(
        () => "Proxy command copied. Build the CLI first, as shown in Connect & Sell.",
        () => "Clipboard access is blocked. You can find the command in Connect & Sell.",
      ),
    },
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
          <Search size={18} />
          <input type="text" role="combobox" aria-label="Search commands" aria-expanded aria-controls={listId}
            aria-activedescendant={current && optionId(current)} autoComplete="off" spellCheck={false} autoFocus
            placeholder="Switch model, go somewhere, do something" value={query} onKeyDown={onKeyDown}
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
                  <command.Icon size={16} />
                  <span className="palette-label">{command.label}</span>
                  {command.isCurrent && <Check size={15} className="positive" aria-label="In use" />}
                  {command.detail && <span className="palette-detail">{command.detail}</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
        {flat.length === 0 && <p className="palette-empty">Nothing matches “{query}”.</p>}
        <div className="palette-foot">
          <span role="status">{status}</span>
          {!status && current?.group === "Switch Model" && !current.isCurrent && chat.messages.length > 0 &&
            <span>The next seller will receive this chat’s earlier messages.</span>}
          {!status && <span aria-hidden="true" className="palette-keys"><kbd>↑</kbd><kbd>↓</kbd> to move <kbd>Enter</kbd> to run</span>}
        </div>
      </div>
    </dialog>
  );
}
