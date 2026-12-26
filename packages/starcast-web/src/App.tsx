/**
 * A plain page that uses every hook, without any design. It shows how they are wired, and is there to
 * be replaced: nothing outside of this file depends on it, apart from the browser tests in `test/browser/`.
 */

import { type FormEvent, useState } from "react";
import {
  type ChatMessage,
  type DirectoryHook,
  type SettleResult,
  type V2ChatHook,
  type VaultHook,
  type WalletHook,
  useDirectory,
  usePoints,
  useV2Chat,
  useVault,
  useWallet,
} from "./hooks/index.js";

export function App() {
  const directory = useDirectory();
  const wallet = useWallet();
  const vault = useVault(wallet);
  const chat = useV2Chat({ wallet, vault, offerings: directory.offerings });
  return (
    <main>
      <h1>Starcast</h1>
      <WalletSection wallet={wallet} />
      <VaultSection vault={vault} />
      <ChatSection chat={chat} directory={directory} />
      <PointsSection />
    </main>
  );
}

function WalletSection({ wallet }: { wallet: WalletHook }) {
  const [secret, setSecret] = useState<string | null>(null);
  const isDemo = wallet.mode === "demo";
  return (
    <section aria-label="Wallet">
      <h2>Wallet</h2>
      <p>
        Mode: <output aria-label="Mode">{wallet.mode}</output>, step:{" "}
        <output aria-label="Step">{wallet.demoProvisionStep}</output>
      </p>
      {wallet.address && <p>Account: <output aria-label="Account">{wallet.address}</output></p>}
      {wallet.manualFaucetUrl && (
        <p>
          Get Testnet USDC for this account at <a href={wallet.manualFaucetUrl}>{wallet.manualFaucetUrl}</a>, then start again.
        </p>
      )}
      {wallet.error && <p role="alert">{wallet.error}</p>}
      <button onClick={() => void wallet.startDemo()} disabled={wallet.isConnecting}>Start demo</button>
      <button onClick={() => void wallet.connectFreighter()} disabled={wallet.isConnecting}>Connect Freighter</button>
      <button onClick={wallet.disconnect} disabled={wallet.mode === "none"}>Disconnect</button>
      <button onClick={async () => setSecret(await wallet.exportDemoSecret())} disabled={!isDemo}>Show secret key</button>
      <button onClick={() => void wallet.clearDemoWallet()} disabled={!wallet.hasDemoWallet}>Delete demo wallet</button>
      {isDemo && secret && (
        <p>
          <code>{secret}</code> <button onClick={() => setSecret(null)}>Hide</button>
        </p>
      )}
    </section>
  );
}

function VaultSection({ vault }: { vault: VaultHook }) {
  const [amount, setAmount] = useState("0.1");
  const isDisabled = vault.status === null || vault.pending !== null;
  const usdc = (value: number | null) => (value === null ? "–" : `${value} USDC`);
  return (
    <section aria-label="Vault">
      <h2>Vault</h2>
      <p>
        Available: <output aria-label="Available">{usdc(vault.availableUsdc)}</output>, reserved:{" "}
        <output aria-label="Reserved">{usdc(vault.lockedUsdc)}</output> in{" "}
        <output aria-label="Open channels">{vault.activeChannels}</output> channels. Account: {usdc(vault.walletUsdc)},{" "}
        {vault.walletXlm ?? "–"} XLM.
      </p>
      {vault.error && <p role="alert">{vault.error}</p>}
      <label>
        USDC <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" />
      </label>
      <button onClick={() => void vault.deposit(amount)} disabled={isDisabled}>Deposit</button>
      <button onClick={() => void vault.withdraw(amount)} disabled={isDisabled}>Withdraw</button>
      {vault.status?.account && !(vault.moduleApproved && vault.sessionAuthorized) && (
        <button onClick={() => void vault.approveModule()} disabled={isDisabled}>Approve this session</button>
      )}
    </section>
  );
}

function ChatSection({ chat, directory }: { chat: V2ChatHook; directory: DirectoryHook }) {
  const [text, setText] = useState("");
  const [settled, setSettled] = useState<SettleResult[]>([]);
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!chat.canSend || text.trim() === "") return;
    setText("");
    void chat.sendMessage(text);
  };
  return (
    <section aria-label="Chat">
      <h2>Chat</h2>
      {directory.error && <p role="alert">{directory.error}</p>}
      <label>
        Model{" "}
        <select value={chat.selectedOffering?.id ?? ""} onChange={(event) => chat.selectModel(event.target.value)}>
          {!chat.selectedOffering && <option value="">{directory.loading ? "Loading" : "Pick a model"}</option>}
          {directory.offerings.map(({ id, offering, sellerAddress }) => (
            <option key={id} value={id}>
              {offering.service_id} by {sellerAddress.slice(0, 6)}
            </option>
          ))}
        </select>
      </label>
      <label>
        <input type="checkbox" checked={chat.requireE2ee} onChange={(event) => chat.setRequireE2ee(event.target.checked)} />{" "}
        Only end-to-end encrypted
      </label>
      <p>End-to-end encryption: <output aria-label="Encryption">{chat.e2eeActive ? "on" : "off"}</output></p>
      <button onClick={chat.newChat}>New chat</button>
      <ul aria-label="Chats">
        {chat.chats.map((thread) => (
          <li key={thread.id}>
            <button onClick={() => chat.selectChat(thread.id)} aria-current={thread.id === chat.activeChatId}>
              {thread.title}
            </button>{" "}
            <button onClick={() => chat.deleteChat(thread.id)} aria-label={`Delete ${thread.title}`}>Delete</button>
          </li>
        ))}
      </ul>
      <ol aria-label="Messages">
        {chat.messages.map((message) => <Message key={message.id} message={message} />)}
      </ol>
      <form onSubmit={send}>
        <label>
          Message <textarea value={text} onChange={(event) => setText(event.target.value)} />
        </label>
        <button type="submit" disabled={!chat.canSend}>Send</button>
        <button type="button" onClick={chat.stopGeneration} disabled={!chat.isStreaming}>Stop</button>
        {chat.blockedBy && <output aria-label="Blocked by">{chat.blockedBy}</output>}
      </form>
      <button onClick={async () => setSettled(await chat.settleOpenChannels())} disabled={chat.isSettling}>
        Settle open channels
      </button>
      <ul aria-label="Settled">
        {settled.map((result) => (
          <li key={result.channelId}>
            {result.channelId.slice(0, 8)}: {result.status}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Message({ message }: { message: ChatMessage }) {
  const { receipt } = message;
  return (
    <li data-role={message.role} data-status={message.status}>
      {message.reasoning && <details><summary>Thoughts</summary>{message.reasoning}</details>}
      <p style={{ whiteSpace: "pre-wrap" }}>{message.text}</p>
      {message.error && <p role="alert">{message.error.message}</p>}
      {receipt && (
        <small>
          Receipt {receipt.receiptHash.slice(0, 12)}: {receipt.turnCostUsdc} USDC for {receipt.usage.input_tokens} tokens in and{" "}
          {receipt.usage.output_tokens} out
        </small>
      )}
    </li>
  );
}

function PointsSection() {
  const points = usePoints();
  return (
    <section aria-label="Points">
      <h2>Points</h2>
      <p>A score of loyalty and reputation. It has no monetary value.</p>
      {points.error && <p role="alert">{points.error}</p>}
      <p>
        Week <output aria-label="Epoch">{points.epochId ?? "–"}</output>:{" "}
        <output aria-label="Ranked">{points.leaderboard?.total ?? 0}</output> {points.role}s ranked
      </p>
      <button onClick={() => points.setRole(points.role === "seller" ? "buyer" : "seller")}>
        Show {points.role === "seller" ? "buyers" : "sellers"}
      </button>
      <ol aria-label="Leaderboard">
        {points.leaderboard?.entries.map((entry) => (
          <li key={entry.address}>
            {entry.address}: {entry.points}
          </li>
        ))}
      </ol>
    </section>
  );
}
