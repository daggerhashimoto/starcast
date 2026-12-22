# /next prototype

**Question:** what would Starcast look like if it opened on the fraud demo and was built around
budgets for agents, with chat as the way to try it?

**Run it:** `npm run next`, then open `/next`. The live app is unchanged at `/`.

Everything runs in the page and in memory. No model, gateway, wallet or contract is involved.

| Real | Made up |
| --- | --- |
| Prices (from `ml/bedrock_catalog.py` with the relay's margin, `scripts/next_catalog.py`) | Replies and how long models think |
| Speeds of four models, measured on live runs | The wait before the first token |
| Ed25519 signatures, the search for the wrong layer, the row arithmetic | The 48-layer model itself (32 columns, SHA-256 instead of Poseidon2) |
| $1 bond and stake, 20-minute window, payout rules (from `opml-judge`) | Example agents and what they spend |

**Before any of this ships**

- Charging for input and hidden thinking changes voucher maths in the gateways, clients and
  possibly the contracts. Live, only visible reply tokens are charged.
- One vault per agent looks possible with today's contract, but the CLI has not been tried with it.
- A live receipt page has to check the vault's key on chain. Here the link carries its own key, so
  the signature only shows that nothing changed after signing.
- A signature does not cover the question, prices, date or dispute result.

**Verdict:** not decided yet. When it is, move the parts worth keeping into the app and delete this.
