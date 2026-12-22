import { truncateId } from "../../config/contracts";
import type { WalletState } from "../../types/soroban";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";

interface Props {
  wallet: WalletState;
  nav: Navigation;
  sidebar?: boolean;
}

export function WalletButton({ wallet, nav, sidebar }: Props) {
  const label =
    wallet.mode === "session"
      ? "Session wallet"
      : wallet.address
        ? truncateId(wallet.address, 4, 4)
        : "Connect wallet";
  const expanded = nav.panel === "wallet";
  const icon = (
    <Icon
      name={wallet.busy ? "loading" : "wallet"}
      className={wallet.busy ? "sc-spin" : ""}
      size={18}
    />
  );
  return (
    <button
      className={sidebar ? "sc-account-wallet" : "sc-wallet"}
      aria-label={`${label} · Wallet menu`}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      onClick={() => nav.show(expanded ? null : "wallet")}
    >
      {icon}
      <span className={wallet.address && wallet.mode !== "session" ? "sc-mono" : undefined}>
        {label}
      </span>
      {!sidebar && <Icon name="down" size={14} />}
    </button>
  );
}

export function NetworkButton({ wallet, nav }: Omit<Props, "sidebar">) {
  const expanded = nav.panel === "config";
  return (
    <button
      className="sc-network"
      aria-label={wallet.networkMatch ? "Stellar Testnet" : "Wrong network"}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      title="Provider and contract settings"
      onClick={() => nav.show(expanded ? null : "config")}
    >
      <i className={wallet.networkMatch ? "sc-led" : "sc-led is-warning"} />
      {wallet.networkMatch ? "Testnet" : "Wrong network"}
    </button>
  );
}
