# Starcast

Starcast lets you chat with Qwen3 without a subscription. Set a budget in free test USDC and pay for the output tokens you use.

## Run locally

Use Node 22.12 or later. From `web/`, run `npm ci` and `npm run dev`. Open the URL Vite prints.

New chats use the [Starcast Qwen3 gateway](https://starcast-gateway.0ai.run) by default. To change it, select **Stellar Testnet** in the home header, or **Testnet** at the bottom of the chat sidebar, and enter a base URL in **Provider for new chats**. Omit `/api/mpp`. Select **Save and check**, then open the model menu to check availability. A `?worker=` URL overrides the saved setting on reload.

**Models & pricing** and the chat picker share the same selection. The catalog includes Qwen3 30B-A3B and Huihui’s Qwen3 14B Abliterated. If a model shows **Needs provider**, the configured gateway serves a different model. In **Models & pricing → Provider settings**, select the model, open **Technical details**, choose **Edit URL** and save its gateway URL. A chat with an open channel keeps its original model.

## Model rates

**Models & pricing** shows USDC per 1M input, output and cached input tokens. Starcast charges for output only, unless a relay publishes a final charge. Then the page, the “At most” line and the review also count your input, and the reply’s receipt lists input, cached input and hidden thinking line by line. Your browser works the charge out from its own numbers, and declines it and stops paying that host if anything doesn’t match. Stopping a reply or losing the connection doesn’t waive the input and the thinking. Their cost arrives up to 30 seconds later. If you don’t wait for it, it is paid with your next message, or when you settle or withdraw. A dash means cached input is unavailable. Both Qwen models list at 1 unit of 0.0000001 USDC per output token, or 0.10 test USDC per million, the lowest rate a voucher can carry. Prices are in USDC, so no exchange rate is involved. Test USDC has no cash value.

Each card uses its own provider quote. If the default gateway is unavailable or serves a different slot, **List price** shows the catalog rate for comparison only. Custom providers without a matching quote show **No provider quote**. A list price can’t authorize a payment.

Models whose replies can be disputed come first, then relay models. Each one has a stroke of light on a log scale from 10 cents to $100 per million. Up to three models show as cards. A longer catalog becomes one list you can search and order by price or by maker, both here and in the chat’s model menu. The page also says how many whole output tokens your chat budget, planned vault deposit or remaining vault balance covers.

If the provider is unavailable, use **View recorded run** to inspect a past Testnet payment. Return to **Chat** to pick up your draft. Viewing the run and retrying the connection never send your message or lock funds.

Once you type a message, the line under the message box says the most the reply can cost. Choose **Review cost** to check it at the quoted rate, excluding network fees. The Testnet deposit funds the whole chat. **Change** lets you adjust it before sending. A small deposit can lower the number of whole tokens available for the reply. Settle the channel to get unused USDC back.

Confirming **Lock … USDC & send** requests an unpaid challenge and checks the contracts, model, price and payment token. Starcast can then fund the session wallet and open a channel. If the rate changes, review it again before opening the channel.

## Payment token and wallets

Starcast pays in Circle's Testnet USDC (contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`). XLM pays only network fees and the trustline reserve. **Stellar Testnet → Payment token contract**, **Payment asset code** and **Payment asset issuer** change the token. Before it adds a trustline or buys USDC, Starcast checks that the contract belongs to that asset. A `?token=` URL overrides the contract for one page load.

Before any channel, top-up or vault deposit, Starcast compares the provider's and the Coordinator's advertised `token_contract_id` with this token. A provider that charges in another token, or names none (an older gateway that charges in XLM), is refused before anything is sent.

The session wallet sets itself up: before its first deposit it gets test XLM from Friendbot, then adds the USDC trustline and buys 50 USDC on the Testnet DEX in one transaction, paying at most 5 XLM per USDC. It buys again only when a deposit needs more. Starcast never swaps for a Freighter wallet on its own. When a Freighter wallet has no trustline or too little USDC, the error says what it needs and **Get test USDC** prepares the same transaction for you to approve in Freighter. You can also use [Circle's faucet](https://faucet.circle.com).

The GPU provider sees the conversation. Keep private keys and sensitive information out of prompts. The local warning can miss secrets.

## The moving ribbon

On the home page a WebGL2 layer slides light along the ribbon in `public/starcast/arc.png`. It answers when you type, pick a starter or change section. The still picture stays in place without a fast graphics chip or with reduced motion, and the layer rests while a panel is open or the tab is hidden. The curve in `components/chat/ribbonLight.ts` was traced from that picture, so trace it again if the picture changes.

## Use in code

Open **Models & pricing → Provider settings → Use in code** to copy a [Starcast CLI](../cli/README.md) command with the current budget and reply limit. The command leaves out your provider URL and chat history. It opens a separate Testnet channel at the rate quoted by the [gateway](../ml/README.md) you choose.

Run `npm ci` and `npm run build` in `cli/`. In bash or zsh, set `SC_PROVIDER` to the gateway base URL and `SC_PROMPT` to a new message in the same shell. Run the copied command from the repository root. The shell stops before starting the CLI if either value is empty.

## Chat

- On the homepage, **Chat**, **Models & pricing**, **How it works**, **Privacy** and **FAQ** replace one another in place. Use **1–5** or the arrow keys on the Orbit arc. **Escape** returns to your draft.
- Select **Chats** on the homepage to open the left drawer. Desktop conversations open with the sidebar visible. Use the sidebar icon to hide or show it. The browser remembers your choice. On phones, tap the sidebar icon to open the drawer. **Orbit** in the sidebar opens channel tools and recorded examples.
- On the home screen, press **/** to focus the message box. **Prompts** inserts an example you can edit before sending.
- While a reply arrives, its cost counts up beside it. Every eight strokes of light are one running total. They brighten once your browser has signed for it. When the reply ends, the same line becomes its receipt.
- Press **Enter** to review the first message or send a follow-up, and **Shift+Enter** for a new line. Reusing a prompt offers **Insert** or **Replace** when a draft exists.
- Press **⌘/Ctrl K** to search titles, drafts and replies. Use the arrow keys to move through matches, **Enter** to open one and **Escape** to clear the search. **Search results** takes you back to the query. On desktop, the first **Tab** stop in the sidebar is **Skip to chat**.
- Open **Chat actions** next to a title to rename a chat or delete it with confirmation. Chats with an opening or open payment channel cannot be deleted. **Escape** cancels an edit.
- If the provider is unavailable, you can still draft a message. **Retry connection** checks the rate without sending the draft or funding a chat.
- Press **⌘/Ctrl Shift K** to filter commands, use the arrow keys to move through them and press **Enter** to choose one. Type a model’s name to switch to it. **⌘/Ctrl Shift O** starts a new chat. On a phone, find **Commands** in the chat list. Use Back or swipe down from a sheet’s handle to dismiss it.
- **Regenerate** and **Continue response** show the maximum extra cost before requesting another paid reply. Both preserve an unfinished draft. Receipts stay attached to each reply. Subsequent prompts use the latest version of a regenerated answer.
- **Branch from here** copies the conversation through that reply. The first send in the branch reviews a separate deposit and shares the copied context with the selected provider. The original channel stays in your chats. On phones, open **Reply actions** beside the receipt.
- **Wrap lines** toggles line wrapping in a code block. On phones it starts enabled. Expand long snippets or use **Copy code** to copy the entire block.
- Open the receipt below a reply to see its cost, trace and cumulative voucher. Hover, tap or use the arrow keys on the trace to read one layer’s hash. **Check signature** is available for the latest eligible voucher.
- Use **Chat settings** to adjust the reply limit. The app signs a voucher every 32 tokens, or more often if the gateway asks. **Dispute test** requests a deliberately altered trace for the next reply. After a dispute, the settlement page replays each round that narrowed the mismatch to one layer.
- Use **Settle** to review the provider payment and expected return. Starting a new chat leaves the previous channel open. If a confirmed top-up is still waiting for the provider, use **Sync balance** to retry that check.
- When the remaining balance cannot buy another token, choose **Review top-up** to continue or **Settle** to close a channel with a valid receipt. The completed summary shows what went to the provider and what returned to the wallet. Network fees are separate.

## Recovery and privacy

**Settle before closing the tab.** Starcast checkpoints drafts, signed vouchers, receipts and settlement progress in the current tab. Wait for an active payment or reply to finish before reloading. A reload can restore only the most recent saved checkpoint. Starcast checks the original wallet, channel and ledger state before enabling payments again. It never automatically sends a prompt, opens a deposit or resumes settlement. Use **View settlement** and **Resume settlement** to continue a paused close.

The encrypted tab snapshot lives in session storage. Its encryption key lives in IndexedDB. So does a record of each open channel, encrypted and without any text: its last receipt and voucher, and the numbers of a reply that a relay may still charge for. If the tab closes, the next one can check and pay that charge. A tab that comes back, also from a browser crash that lost its latest changes, goes on from that record. It may skip some voucher numbers then, so that none is used twice. Of closed tabs, Starcast keeps at most 50 such records. Wallet signing keys stay in the existing wallet storage. Web Locks keep duplicated tabs from reusing a live voucher sequence. If this browser blocks recovery, keep the tab open and finish the channel in the same session.

**Privacy → Data settings → Save history on this device** is off by default. Turning it on stores drafts and settled conversation text in this browser for later visits. A saved conversation needs a new deposit review to continue. Anyone using this browser profile can read saved chats. Turning the option off erases the device library. Chats already loaded in open tabs stay available there. Starcast omits detected sensitive text when saving, but the detector cannot guarantee complete redaction.

## Verify

Run `npm run build` for TypeScript and production bundling. For the UI tests, install the matching browser once with `npx playwright install chromium`, then run `npm run test:ui`. After setup, `make check-web` at the repository root runs both steps.

For WebKit, run `npx playwright install webkit` followed by `STARCAST_BROWSER=webkit npm run test:ui`. Chromium also checks clipboard contents.

The tests start a separate server on loopback. They use scripted replies and a simulated ledger that survives a page reload in the same test. External browser requests are blocked. The tests exercise stream parsing, voucher signing, recovery, navigation, motion, chat controls and settlement. They do not verify GPU inference or submit Stellar transactions.
