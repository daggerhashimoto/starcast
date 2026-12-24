# Starcast

**An AI with no server.** It runs in the browsers of the people who use it. Stellar pays every device for every word, and takes the stake of a device that lies.

![A dare: the AI has said "butterfly", two devices have signed that, and Stellar pays in 1:41 unless somebody proves them wrong. Every star is a device that runs a slice of the AI.](docs/images/sky.png)

## Try it

Live, on Stellar's test network: **https://starcast.0ai.run/swarm/**

Or run it yourself. You need Node 22.12 or later, and nothing else:

```bash
make start
```

This installs the web app and opens it at http://localhost:5173/swarm/. There is no account, no key and no wallet to set up: the page gets its own test money.

| In about | Do this | What it shows |
| :--- | :--- | :--- |
| 10 seconds | Ask something. | The AI is split across several devices in your browser. No request leaves for an AI company. |
| 1 minute | **Add a device**, and scan the code with a phone. | The phone takes a slice and earns with every word. With enough devices, a bigger AI takes over. |
| 1 minute | **Make a star lie**. | Another device notices, a contract works out one number itself, and the liar loses its stake. |
| 3 minutes | **Win a dare**: get the AI to say a certain word. | A contract pays you for something that an AI said. Nobody can refuse, and nobody has to judge. |

## Why

If you ask an AI over the internet, you trust whoever runs it. They can swap in a cheaper model, change the answer, or switch it off, and you cannot tell. That is annoying in a chat. For a smart contract it is a wall: a contract cannot act on what an AI says, because nobody can prove what the AI said.

Starcast removes that trust in three steps.

1. **One right answer.** The AI runs on whole numbers only. A phone, a laptop and a Stellar contract get exactly the same result, down to the last digit.
2. **Everybody signs.** Each device signs a fingerprint of all that it computed. It also puts down a stake.
3. **One number is enough.** Whoever does the work again and gets something else names one place where the two differ. A contract on Stellar works out that single number itself, from the published weights. If the device was wrong, its stake is gone.

So a contract can ask an AI a question and act on the answer, as long as one honest person is looking.

## Dares: money that moves because an AI said something

A dare is a contract with a prize in it: *the first who gets the AI to say "butterfly" wins 1 USDC. You may not write "butterfly" yourself.*

1. You talk to the AI until it says the word.
2. Your devices sign the answer, and you claim the prize.
3. For ten minutes, everybody can work the answer out again. Every open page does that by itself.
4. If nobody proves it wrong, the contract pays you. It does not ask anybody.

Anybody can put up a dare. Players can try as often as they like, and only pay a small fee when they claim. We put up some that we could not win ourselves.

To see it fail, claim a word that the AI never said ("Claim it anyway?"). It costs you your stake.

## How it works

```text
              you ask
                 |
   +-------------v--------------+        every device signs what it did
   |  phone     laptop   phone  |  ------------------------------------+
   |  layers    layers   layers |                                      |
   |  0 to 9    10 to 23 24 to 31                                      v
   +-------------+--------------+                          one signature from you
                 |                                         pays all of them
                 v                                                     |
              the word                                                 v
                                                                    Stellar
   somebody does a slice again  ---- "this number is wrong" ---->  works out that
                                                                   one number, and
                                                                   takes the stake
```

- **Devices find each other through Stellar.** Their first messages go through a contract, encrypted. After that they talk directly (WebRTC). There is no server of ours in between.
- **The model grows with the crowd.** Two devices run SmolLM2 360M. A few more run MiniCPM5 1B.
- **It heals.** If a device leaves in the middle of a word, another one takes over.
- **You pay per word.** You sign one running total for all devices, off the ledger. They cash it in whenever they like.

The rulebook, with every byte that is signed and every rule of the contracts, is [docs/SWARM.md](docs/SWARM.md).

## On Stellar

| Contract | What it does |
| :--- | :--- |
| [`starcast-swarm`](contracts/starcast-swarm) | Stakes, payments, disputes, questions from other contracts |
| [`starcast-dares`](contracts/starcast-dares) | Prizes for what the AI says |

Everything is paid in Circle's test USDC. XLM only pays for transactions.

## What we measured

On a MacBook with an M1 chip and 16 GB, in Chrome.

| | |
| :--- | :--- |
| From opening the page until SmolLM2 360M is ready | 1:45 minutes the first time, with the download from Hugging Face; about 4 s after that |
| SmolLM2 360M on one laptop | about 40 words per second |
| From a false claim to the verdict of the contract | 28 s with a single tab open |
| What it costs a contract to read an answer of 120 words from five devices | 36 of the 400 million instructions that a transaction may use |

## What it cannot do

- **Somebody has to look.** A lie is only caught if one honest page or [watcher](scripts/swarm_watcher.mjs) works the answer out again in time. We keep one running. Whoever puts up a dare with a high prize should do the same.
- **It is not private.** The devices that run your question can read it. A claim is public.
- **It is not fast, and the models are small.** A data centre is quicker. This is about not having to trust one.
- **A device that crashes at the wrong moment can lose its stake**, if it is accused and cannot show its work in time.
- **Test money only.** Nobody outside has audited the contracts.

[docs/SWARM.md](docs/SWARM.md#11-what-this-does-not-protect-against) has the full list, with the attacks that we tried and what they cost.

## What others have done

Running one model on many people's machines is not new: Petals, exo and Parallax do it. Contracts on Stellar that check small AI models exist as well. Paying whoever talks an AI into something was made popular by Freysa. What Starcast adds is that these come together: the model is split across strangers' browsers, each device is paid by the word, and a Stellar contract can check any single number of a real language model, so that money can depend on what it said.

## What is in here

| Folder | |
| :--- | :--- |
| [`contracts/starcast-swarm`](contracts/starcast-swarm), [`contracts/starcast-dares`](contracts/starcast-dares) | The two contracts (Rust, Soroban) |
| [`crates/whole-ai`](crates/whole-ai) | The AI in whole numbers, shared by the contract and the engine |
| [`crates/whole-ai-engine`](crates/whole-ai-engine) | The engine that runs in the browser (WebAssembly) |
| [`web/src/swarm`](web/src/swarm) | The page, the devices, payments, links between browsers, and the same engine for graphics cards (WebGPU) |
| [`ml/whole_ai.py`](ml/whole_ai.py) | A second version of the AI in Python that the others are tested against |
| [`scripts`](scripts) | `swarm_network.mjs` puts the contracts on a network, `swarm_watcher.mjs` checks claims all the time, `swarm_volunteers.mjs` offers devices |

### Tests

```bash
make check-swarm
```

The tests that need a Stellar network start one in Docker.

## The other Starcast

This repository also holds the first version: pay-per-token AI from single providers, with payment channels and a vault. It still runs at https://starcast.0ai.run, and is described in [docs/PROVIDERS.md](docs/PROVIDERS.md).

## License

[MIT](LICENSE)
