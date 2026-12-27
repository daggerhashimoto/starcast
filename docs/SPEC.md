# Starcast protocol

How buyers and sellers of AI inference find each other, talk, and pay per token in USDC on Stellar. This is the v2 protocol. The first one, with fraud proofs for model weights and a shared vault, is documented at the git tag `v1-final`.

The code is the last word on every byte: `crates/starcast-wire` for what a buyer signs for the contracts, and `packages/starcast-protocol` for everything else. The relay for free replies speaks another protocol, see [RELAY.md](RELAY.md).

## Who does what

| Part | Role | Has to be trusted with |
| :--- | :--- | :--- |
| Buyer | The web app, the desktop app, or the CLI's local proxy. Holds the key that signs payments | |
| Seller | A `starcast-node` in front of a model server | The prompt, and running the model it names |
| Directory | Lists signed offers, tests sellers, and passes requests on to sellers that have no open port | Being reachable. It sees who talks to whom, and the text only of requests that are not encrypted |
| `starcast-deposits` | Holds the USDC of all buyers | Its admin admits channel modules, after a delay |
| `starcast-channels` | Checks signatures and deadlines. Holds no money | |

Nothing on the ledger proves which model answered. The directory tests sellers with small paid requests and lists those that pass, which catches a bad seller but proves nothing about a single reply.

## Contracts

Both are `no_std` Rust on `soroban-sdk` 30.0.0, compiled to `wasm32v1-none` without a single floating-point type or instruction. The live Testnet pair is version 2.1:

| Contract | Testnet ID |
| :--- | :--- |
| `starcast-deposits` | `CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO` |
| `starcast-channels` | `CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S` |
| USDC (Circle, Testnet) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

Amounts are in stroops: 0.0000001 USDC. XLM pays only network fees and reserves. Ledgers close about every 5 seconds, which is where the times below come from.

### `starcast-deposits`

A buyer's balance has two parts: `available`, which only the buyer can withdraw, and what is locked in channels.

- **Deposit and withdraw:** `deposit` also sets the Ed25519 key that signs the buyer's payments. `withdraw` returns any part of `available`, and nobody can block it.
- **Modules:** only a channel module that the admin admitted *and* the buyer approved (`approve_module`) can lock money. Admission is announced on the ledger, waits for a timelock, is open for about a day, and is tied to the code that the module had when it was proposed.
- **Stopping a module:** the admin can freeze one for good, and a buyer can revoke an approval. Both stop new locks. Locks that exist can always be settled and released.
- **Keys:** `rotate_signing_key` replaces the key. Reserves and top-ups that the old key signed and nobody has used stop working. Open channels go on with the key they were opened with. `bump_nonce_floor` cancels unused reserves without a new key.
- **Fees:** a fee that the token refuses to pay to the treasury waits here for `claim_unpaid_fee`. The seller is paid all the same.

### `starcast-channels`

A channel is one buyer's money set aside for one seller. Its ID is `SHA-256(buyer key || SHA-256(seller address as XDR) || 16-byte salt)`, so nobody else can take it first, and a record is never deleted, so a reserve opens one channel at most.

| Entry point | Who | What it does |
| :--- | :--- | :--- |
| `open_channel` | Seller | Locks what the buyer's `ReserveAuth` allows |
| `top_up_channel` | Seller | Raises the lock to the total in a `TopUpAuth`, signed with the buyer's current key |
| `close_channel` | Seller | Pays a `SpendingAuth` less the protocol fee, and returns the rest to the buyer |
| `cancel_channel` | Seller | Returns everything to the buyer |
| `request_close` | Buyer | Starts the close timeout, in which the seller can still settle |
| `finalize_timeout_close` | Anyone | Returns everything to the buyer once the close timeout or the channel's lifetime is over |
| `verify_spending_readonly` | Anyone | Says whether `close_channel` would take a voucher |

- **A seller settles in time or not at all.** Once someone has finalized the refund, a voucher is worth nothing.
- **Limits:** the protocol fee is at most 5% (2.5% by default), the close timeout 5 minutes to 1 hour (15 minutes), and a channel lives for at most 3 days (24 hours).
- **The configuration never changes.** New terms need a new contract, which goes through the timelock of `starcast-deposits`.

## What a buyer signs for the ledger

Three messages, big-endian, signed with Ed25519 as they are. All begin with the same 80 bytes, so a signature is good for one kind of message, one network and one contract:

`tag (16) || SHA-256(network passphrase) (32) || starcast-channels contract hash (32)`

| Message | Tag | Bytes | After the header |
| :--- | :--- | :--- | :--- |
| `ReserveAuth` | `STARCAST_V2_RSV1` | 208 | buyer hash (32), seller hash (32), channel ID (32), most to lock (`i128`), deadline ledger (`u32`), lifetime in ledgers (`u32`), nonce (`u64`) |
| `TopUpAuth` | `STARCAST_V2_TOP1` | 164 | channel ID (32), new total (`i128`), deadline ledger (`u32`), seller hash (32) |
| `SpendingAuth` | `STARCAST_V2_SPD1` | 200 | channel ID (32), number (`u64`), total spent (`i128`), usage hash (32), receipt hash (32) |

Buyer and seller hashes are `SHA-256(address as XDR)`. A `SpendingAuth`, or voucher, names the total since the channel opened. So the newest one replaces all others, and the seller needs only that one.

`packages/starcast-protocol/testdata/v2_wire_vectors.json` holds test vectors. The protocol package, the web app, the CLI and the desktop app's Rust code all check against it.

## Offers

A seller publishes a manifest: its address, its models with prices and limits, how to reach it, and its encryption key. It is signed with the key inside the seller's address (`STARCAST_V2_MAN1`), so it proves who gets paid, and it expires after 30 seconds to 15 minutes. Buyers check it themselves and need not trust the directory for prices.

| Directory route | What for |
| :--- | :--- |
| `POST /v1/manifests` | A seller publishes its offers |
| `GET /v1/offerings` | Buyers look for a model |
| `POST /v1/route/<seller key>/<infer, voucher or close>` | Requests to a seller |
| `/v1/tunnel` (WebSocket) | A seller without an open port waits here for requests |
| `GET /v1/telemetry/quality` | How sellers did in tests |
| `GET /v1/health` | Whether it runs |
| `POST /v1/testnet/faucet` | Test USDC for new visitors, if it is turned on. Testnet only |

## One reply

1. The buyer signs a `ReserveAuth` if there is no channel yet, and sends the request. A signature over the exact body and the agreed prices goes with it (`STARCAST_V2_REQ1`), because channel IDs are public. A request ID is good for one time.
2. The seller opens the channel on the ledger if it is new, runs the model, and streams the reply.
3. The seller ends with a signed receipt (`STARCAST_V2_RCP1`): the tokens, the prices, the total so far, and hashes of the request and the reply.
4. The buyer checks the receipt against what it sent and saw, and signs a voucher for the total. **If anything does not add up, it signs nothing.**
5. The seller settles the newest voucher when the channel has been idle for a while, when the buyer asks, or before the channel ends.

| Header | Holds |
| :--- | :--- |
| `x-starcast-auth` | The signature over the request |
| `x-starcast-reserve`, `x-starcast-topup` | A `ReserveAuth` or `TopUpAuth` |
| `x-starcast-voucher` | A `SpendingAuth` |
| `x-starcast-e2ee` | The buyer's key for an encrypted request |

### Counting

Prices are whole nanodollars per token: 100 is $0.10 per million tokens. There are four of them (input, cached input, cache writes, output), and a second set can apply above a context length. Reasoning costs what output costs. Each token is counted once.

100 nanodollars are one stroop. Only the running total of a channel is rounded up, so rounding costs a buyer less than one stroop per channel. A buyer pays for no more input than the bytes it sent plus 4,096 tokens for the chat template, and for no more output than it asked for.

## Encryption: `STARCAST_E2EE_V1`

Encrypts a request and its reply between buyer and seller. The directory and every proxy on the way see ciphertext, sizes and times.

- **Keys:** X25519 between a new buyer key for each request and the seller's key from its signed manifest. HKDF-SHA256 turns the shared secret into four keys, bound to the channel and the request ID.
- **Ciphertext:** AES-256-GCM. The tag also covers the channel, the request, the seller, and the place in the stream, so nothing can be changed, moved, repeated or left out in the middle.
- **A reply that is cut off** shows by its missing receipt. The buyer then signs nothing for it.
- **Sizes:** each piece of a reply is padded to a multiple of 64 bytes.
- **Hashes:** receipts and prices are hashed with a key of their own (HMAC), because a plain hash of a short reply could be guessed.
- **No quiet fallback:** a reply to an encrypted request must be encrypted too, or the buyer refuses it.

What it does not do:

- **The seller reads the prompt**, since its model has to. Encryption is not anonymity either: the seller sees the buyer's address, and payments are public.
- **An old key can open old requests.** A seller's key lasts as long as its process. Whoever takes it from a running seller can read what was recorded for it until then.
- **The free relay is not covered.** It is a different path, see [RELAY.md](RELAY.md).

## Points

`packages/starcast-points` reads settled channels from the ledger and gives sellers and buyers points each week. Points follow the protocol fees that were really paid, and an audit takes out trades between linked wallets. They have no monetary value.
