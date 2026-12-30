import { type ReactNode, useState, useSyncExternalStore } from "react";
import { shorten } from "../components/format.js";
import { CopyButton } from "../components/ui.js";
import type { SettingValues } from "./bridge.js";
import { isMac } from "./host.js";
import { type Drawing, Ic } from "./icons.js";
import { exact } from "./money.js";
import { Sheet, Switch } from "./parts.js";
import { services } from "./services.js";
import { THEMES, type Theme } from "./theme.js";
import type { MoneyHook } from "./useMoney.js";

export type Tab = "general" | "wallet" | "privacy";

const TABS: readonly { id: Tab; name: string; icon: Drawing }[] = [
  { id: "general", name: "General", icon: "tune" },
  { id: "wallet", name: "Wallet", icon: "wallet" },
  { id: "privacy", name: "Privacy", icon: "guard" },
];

interface SettingsProps {
  tab: Tab;
  setTab: (tab: Tab) => void;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  /** Null until the app has told. */
  values: SettingValues | null;
  /** Resolves to what holds afterwards. */
  onChange: (change: Partial<SettingValues>) => Promise<SettingValues | null>;
  /** Null without a wallet. */
  address: string | null;
  money: MoneyHook;
  isWalletReady: boolean;
  /** What deleting the wallet is waiting for, or why the last action failed. */
  walletNote: string | null;
  isWalletBusy: boolean;
  onAdd: () => void;
  onWithdraw: () => void;
  onShowSecret: () => void;
  onDeleteWallet: () => void;
  requireE2ee: boolean;
  setRequireE2ee: (required: boolean) => void;
  hasChats: boolean;
  onDeleteChats: () => void;
  onClearActivity: () => void;
  onClose: () => void;
}

export function Settings(props: SettingsProps) {
  const { tab, setTab, onClose } = props;
  return (
    <Sheet label="Settings" className="settings" onClose={onClose}>
      <header>
        <strong>{TABS.find(({ id }) => id === tab)!.name}</strong>
        <button type="button" className="btn" onClick={onClose}>Done</button>
        <div className="tabs" role="tablist" aria-label="Settings" onKeyDown={(event) => {
          const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
          if (!step) return;
          const next = (TABS.findIndex(({ id }) => id === tab) + step + TABS.length) % TABS.length;
          setTab(TABS[next]!.id);
          (event.currentTarget.children[next] as HTMLElement).focus();
        }}>
          {TABS.map(({ id, name, icon }) => (
            <button type="button" role="tab" key={id} id={`tab-${id}`} aria-selected={id === tab} aria-controls="settings-pane"
              tabIndex={id === tab ? 0 : -1} autoFocus={id === tab} onClick={() => setTab(id)}>
              <Ic name={icon} size={19} />{name}
            </button>
          ))}
        </div>
      </header>
      <div className="pane" role="tabpanel" id="settings-pane" aria-labelledby={`tab-${tab}`}>
        {tab === "general" ? <General {...props} /> : tab === "wallet" ? <WalletPane {...props} /> : <Privacy {...props} />}
      </div>
    </Sheet>
  );
}

function Line({ name, note, children }: { name: string; note?: string; children: ReactNode }) {
  return <div className="line"><div>{name}{note && <small>{note}</small>}</div>{children}</div>;
}

function General({ theme, setTheme, values, onChange }: SettingsProps) {
  // The system may refuse. The switch goes back then, and this says why.
  const [refused, setRefused] = useState<keyof SettingValues | null>(null);
  const toggle = (key: keyof SettingValues, name: string, note?: string) => (
    <Line name={name} {...(refused === key ? { note: "Your system blocked this change" } : note ? { note } : {})}>
      <Switch label={name} checked={values?.[key] ?? false} disabled={!values} onChange={(checked) => {
        setRefused(null);
        void onChange({ [key]: checked }).then((now) => setRefused(now?.[key] === checked ? null : key));
      }} />
    </Line>
  );
  return (
    <div className="group">
      <Line name="Appearance">
        <div className="seg" role="group" aria-label="Appearance">
          {THEMES.map((name) => (
            <button type="button" key={name} aria-pressed={name === theme} onClick={() => setTheme(name)}>{name}</button>
          ))}
        </div>
      </Line>
      {toggle("openAtLogin", "Open at login")}
      {toggle("keepRunning", "Keep running when the window is closed", `Starcast stays in the ${isMac ? "menu bar" : "system tray"}`)}
      {toggle("notifyWhenReady", "Tell me when a reply is ready")}
    </div>
  );
}

function WalletPane({ address, money, isWalletReady, walletNote, isWalletBusy, ...props }: SettingsProps) {
  if (!address) {
    return <div className="group"><Line name="No wallet yet" note="Set up Starcast to create one"><button type="button" className="btn" onClick={props.onAdd}>Set Up…</button></Line></div>;
  }
  const { balance, held, kept } = money;
  const notes = [
    held > 0n && `${exact(held)} USDC reserved for open chats`,
    kept > 0n && `${exact(kept)} USDC kept in your wallet`,
  ].filter(Boolean).join(". ");
  return (
    <>
      <div className="group">
        <Line name="Balance" {...(notes ? { note: notes } : {})}><b className="num">{balance === null ? "–" : exact(balance)} USDC</b></Line>
        <Line name="Address"><span className="mono muted" title={address}>{shorten(address, 8, 8)}</span><CopyButton value={address} label="address" text /></Line>
        <Line name="Move USDC">
          <button type="button" className="btn" onClick={props.onAdd}>Add Funds…</button>
          <button type="button" className="btn" disabled={!isWalletReady || (balance === 0n && kept === 0n)} onClick={props.onWithdraw}>Withdraw…</button>
        </Line>
      </div>
      <div className="group">
        <Line name="Secret key" note="This key controls your wallet. Keep a private backup."><button type="button" className="btn" onClick={props.onShowSecret}>Show…</button></Line>
        <Line name="Delete this wallet" {...(walletNote ? { note: walletNote } : {})}>
          <button type="button" className="btn red" disabled={isWalletBusy} onClick={props.onDeleteWallet}>Delete…</button>
        </Line>
      </div>
    </>
  );
}

function Privacy({ requireE2ee, setRequireE2ee, hasChats, onDeleteChats, onClearActivity, isWalletBusy }: SettingsProps) {
  const { activity } = services();
  const { entries, keepProof, unreadable, saved } = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const [changing, setChanging] = useState(false);
  const [removing, setRemoving] = useState(false);
  async function saveProof(keep: boolean) {
    setChanging(true);
    await activity.keepProof(keep);
    setChanging(false);
    setRemoving(false);
  }
  return (
    <div className="group">
      <Line name="Require encrypted chats" note="Only use models that support encryption.">
        <Switch label="Require encrypted chats" checked={requireE2ee} onChange={setRequireE2ee} />
      </Line>
      <Line name="Chat history" note={`Manage chats saved on this ${isMac ? "Mac" : "computer"}.`}>
        <button type="button" className="btn red" disabled={!hasChats} onClick={onDeleteChats}>Delete All Chats…</button>
      </Line>
      <Line name="Keep signed bills" note="Turning this off removes saved signatures and keeps bill summaries.">
        <Switch label="Keep signed bills" checked={keepProof} disabled={isWalletBusy || changing || removing} onChange={keep => {
          if (!keep && entries.some(entry => entry.receipt)) setRemoving(true);
          else void saveProof(keep);
        }} />
      </Line>
      {removing && <Line name="Remove all saved signatures?" note="You can’t recover them from the summaries.">
        <button type="button" className="btn" onClick={() => setRemoving(false)}>Cancel</button>
        <button type="button" className="btn red" disabled={changing || isWalletBusy} onClick={() => void saveProof(false)}>Remove Signatures</button>
      </Line>}
      <Line name="Request activity" note="Save up to 750 requests on this computer. Clearing activity keeps your chats and payment channels.">
        <button type="button" className="btn red" disabled={isWalletBusy || changing || (!entries.length && !unreadable && saved)}
          onClick={onClearActivity}>Clear Activity…</button>
      </Line>
      {!saved && <div className="line warn" role="alert">Some activity changes couldn’t be saved.</div>}
    </div>
  );
}
