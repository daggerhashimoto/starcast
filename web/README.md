# Starcast

Starcast streams Qwen3 conversations through payment channels on Stellar Testnet.

## Run locally

Use Node 22.12 or later. From `web/`, run `npm ci` and `npm run dev`. Open the URL Vite prints.

To connect a Qwen3 gateway, select **Stellar Testnet** in the header and enter its base URL in **Provider for new chats**. Omit `/api/mpp`. Select **Save and check**, then open the model menu to check availability. The default tunnel can expire. A `?worker=` URL overrides the saved setting on reload.

Before the first message, review the Testnet deposit and the maximum cost of that reply. Use **Change** to adjust the deposit and **Apply deposit** to update the review. Confirming **Lock … XLM & send** requests an unpaid challenge and checks the contracts, model and price. Starcast can then fund the session wallet with Friendbot and open a channel. If the rate changes, review it again before opening the channel.

The GPU provider sees the conversation. Keep private keys and sensitive information out of prompts. The local warning can miss secrets.

The app talks directly to the [MPP gateway](../ml/README.md). The **Model** panel also offers a command for the [Starcast CLI](../cli/README.md). To use it, run `npm ci` and `npm run build` in `cli/`, then run the copied command from the repository root. The CLI opens its own Testnet channel.

## Chat

- Choose a tool on the Orbit arc with **1–6**, or move between tools with the arrow keys and press **Enter**. In a conversation or report, open **Orbit** beside the Starcast logo.
- On the home screen, press **/** to focus the message box. **Prompts** inserts an example you can edit before sending.
- Press **Enter** to review the first message or send a follow-up, and **Shift+Enter** for a new line. Reusing a prompt offers **Insert** or **Replace** when a draft exists.
- Use **⌘/Ctrl K** to search titles and messages. Use **⌘/Ctrl Shift O** to start a new chat.
- Open the receipt below a reply to see its cost, trace and cumulative voucher. **Check signature** is available for the latest eligible voucher.
- Use **Chat settings** to adjust the reply limit and signing cadence. **Dispute test** requests a deliberately altered trace for the next reply.
- Use **Settle** to review the provider payment and expected return. Starting a new chat leaves the previous channel open. If a confirmed top-up is still waiting for the provider, use **Sync balance** to retry that check.
- Settle open channels before reloading or closing the tab. Chat history and vouchers live in memory. The existing session wallet and provider settings use browser storage.

## Verify

Run `npm run build` for TypeScript and production bundling. For the UI tests, install the matching browser once with `npx playwright install chromium`, then run `npm run test:ui`. After setup, `make check-web` at the repository root runs both steps.

For WebKit, run `npx playwright install webkit` followed by `STARCAST_BROWSER=webkit npm run test:ui`. Chromium also checks clipboard contents.

The tests start a separate server on loopback. They use scripted replies and in-memory contract responses, block external browser requests and exercise the app’s stream parser, voucher signing, chat controls and settlement UI. They do not verify GPU inference or submit Stellar transactions.
