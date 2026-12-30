# Starcast desktop

The Tauri app runs paid chats on Stellar Testnet. Its [page](../starcast-web/src/desktop/App.tsx) shares the web buyer’s signed offers, quote calculation, billing checks and channel rules. The desktop app has no free relay or web search.

## Before sending

Choose a seller in the model picker. Its example compares the cost of 1,000 fresh input tokens and 500 output tokens. Check **Price & Limit** for the actual draft, including earlier messages that fit this recipient. The estimate assumes fresh input and the full output limit. The maximum charge and potential additional reserve are separate amounts. Unspent reserves return when the channel closes.

The seller can read the message. An encrypted route protects it on the way to the seller. The seller may also forward it to the processor named in the offer. The signature identifies who made that declaration. Processing location, retention and hardware remain unverified.

A different offer starts a new conversation. The app can carry an unsent draft for review and keeps earlier turns in the old chat. A material price, processor or recipient change requires review before sending. Accepting new terms does not send anything.

## Deposits and withdrawals

Open **Add funds** or **Withdraw** from the balance menu to check an interrupted transfer. **Check status** checks the existing transaction ID without signing or repeating it. If the first deposit succeeded, **Finish setup** can authorize the remaining permission. If it failed, setup may deposit 0.20 Testnet USDC again. Clearing the reminder manually cannot cancel a transaction.

The app normally moves new USDC into the chat balance and keeps withdrawn USDC in the wallet. If it cannot remember the amount, review the warning before withdrawing. On recovery, check the wallet balance and choose how much to leave there before automatic deposits resume. A separate warning appears if the device cannot save the transaction ID. Save that ID before continuing or cancel the transfer.

## Receipts and recovery

Open **Activity → Requests** to see individual attempts, including interruptions, later bills and disputes. A checked bill and a buyer’s authorization are separate steps. Only the final voucher identifies a receipt on Stellar. Open the channel events to see the settlement, seller payout, fee, released amount or refund when the index and the ledger agree.

**Activity → Channels** starts with this wallet’s local recovery records. To find a missing one, paste its channel ID or choose **Find My Channels**. The latter sends your public wallet address to the event index. An index outage can leave history incomplete. Recovery still works by ID when the configured Stellar contract is reachable.

1. Choose the channel and check its buyer, seller, amount and ledger height.
2. Choose **Settle This Channel** to ask just that seller to close. **Settle Now** in Details asks all known sellers.
3. If the seller is gone, choose **Request Close** and confirm. The seller may still settle before timeout.
4. Check the refund ledger. Once it arrives, refresh and confirm **Refund Reserve** if the channel is still open. An already expired channel can be refunded immediately.

Keep access to the wallet until you’ve checked the outcome. A closed record alone cannot establish whether a payment or a refund won. A failed read or another buyer’s channel cannot enable recovery.

## Privacy and release boundaries

Chats and request activity are stored as **plain text** in the app’s local storage. Drafts live in memory. Settings → Privacy lets you delete chats and clear activity separately. The device keeps up to 750 recent requests. Signed bill retention is off by default. Turning it off again removes saved signatures. Clearing activity leaves channel records available for recovery. The activity export omits message content, IDs, keys and signatures.

The renderer never receives a private key. Rust uses the system key store and [checks what can be signed](src-tauri/src/keys/rules.rs). The page’s network policy allows only local IPC. The [Rust network layer](src-tauri/src/network.rs) checks hosts and headers and refuses redirects. The event index uses the existing points host. Release builds exclude the test driver.

## Checks

Run `make check-desktop` for the page policy, bridge, release checks and native tests. Run `make check-web-browser` for the rendered desktop scenarios alongside the web suite. With dependencies installed and the web tests compiled by `make check-web`, replay the desktop scenarios alone from `packages/starcast-web` with the following commands.

```sh
npm run build:desktop
node --test --test-concurrency=1 .test-build/starcast-web/test/desktop*.test.js .test-build/starcast-web/test/browser/desktop*.test.js
```

The harness runs against an in-memory ledger and generated test identities. It checks requests through a stand-in for the native bridge. It does not use a real keychain, call live services or move real funds.
