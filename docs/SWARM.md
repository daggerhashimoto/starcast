# The Starcast swarm

One AI, run by many strangers' devices at once. No server holds it. Each device runs a slice, gets paid for every word, and loses its stake if it gets a single number wrong.

This file is the rulebook. The engine, the contract, the web app and the reference in `ml/whole_ai.py` all follow it, and `testdata/swarm/` holds the vectors that keep them equal.

1. [How it works](#1-how-it-works)
2. [The whole-number model](#2-the-whole-number-model)
3. [The model's fingerprint](#3-the-models-fingerprint)
4. [What a device signs](#4-what-a-device-signs)
5. [Money](#5-money)
6. [Catching a wrong number](#6-catching-a-wrong-number)
7. [Questions from other contracts](#7-questions-from-other-contracts)
8. [Finding each other](#8-finding-each-other)
9. [Where a model comes from](#9-where-a-model-comes-from)
10. [Dares](#10-dares)
11. [What this does not protect against](#11-what-this-does-not-protect-against)

## 1. How it works

- A language model is a stack of layers. The swarm cuts the stack into **slices** and gives each device one slice. Word by word, the first device passes a row of numbers to the second, and so on. The last one picks the next word.
- The model uses **whole numbers only**. A phone, a laptop and a Stellar contract all get exactly the same result, so there is one right answer for every number inside the AI.
- Each device signs a fingerprint of everything it computed. Anyone can run the same slice again. If one number differs, a Stellar contract works that number out itself and takes the stake of the device that got it wrong.
- The person asking signs one running total that pays every device.

Words used below: a **position** is a place in the conversation, counted from 0, holding one token. A **row** is a list of numbers for one position.

## 2. The whole-number model

The shape is Llama's: normalise, attention, add, normalise, gated feed-forward, add. A model is described by a config of nine `u32` values, in this order:

| Name | Meaning | 135M model |
| :--- | :--- | ---: |
| `d` | width of the running state | 576 |
| `layers` | number of layers | 30 |
| `heads` | attention heads (`H`) | 9 |
| `groups` | key and value groups (`K`), a divisor of `heads` | 3 |
| `head` | numbers per head (`hd`), even | 64 |
| `ff` | width of the feed-forward part | 1536 |
| `vocab` | number of tokens | 49152 |
| `positions` | longest conversation | 1024 |
| `ms` | `round(2^20 / sqrt(head))` | 131072 |

### Rules for numbers

- **Every number is stored little-endian**, in rows, leaves and signed messages alike.
- `>>` on a negative number rounds down. `floor(a / b)` also rounds down, and `b` is always positive.
- `rsh(x, s) = (x + 2^(s-1)) >> s`, for `s >= 1`.
- `clip(x, m)` limits `x` to `-m ... m`. `clamp32` limits it to the range of `i32`.
- `bits(m)` is the number of binary digits of `m >= 0`, so `bits(0) = 0`.
- `isqrt(n)` is the whole part of the square root.
- `expneg(z)`, for `0 <= z < 2^17`, is `e^(-z / 4096)` with 30 fraction bits: `(((E0[z >> 12] * E1[(z >> 6) & 63]) >> 30) * E2[z & 63]) >> 30`. The tables hold `round(2^30 * e^-n)` for 32 values of `n`, `round(2^30 * e^(-n/64))` and `round(2^30 * e^(-n/4096))` for 64 each.

| Row | Type | Fraction bits | Limit |
| :--- | :--- | ---: | :--- |
| running state `X`, `XM`, `XO` | `i32` | 12 | `clamp32` |
| normalised state `h` | `i16` | set per norm (`Y`) | `clip` 32767 |
| queries `Q`, keys `Kt` | `i16` | 8 | `clip` 8191 before turning |
| values `Vt`, mixed values `Z` | `i16` | 10 | `clip` 32767 |
| attention scores `S` | `i32` | 12 | none needed |
| gate `G`, up `U` | `i16` | 8 | `clip` 32767 |

### Two building blocks

**`norm(x, gain, Y)`** brings a row to a standard size:

```
b    = max(0, bits(max|x_i|) - 22)
s_i  = x_i >> b
r    = max(1, isqrt(floor(sum(s_i^2) / d) << 16))
h_i  = clip(floor((s_i * gain_i * 2^(Y - 4)) / r), 32767)          Y >= 4
```

**`linear(h, W)_j`** multiplies a row by one row of weights:

```
acc  = sum(h_i * W[j][i])
y_j  = rsh(acc * m_j, shift)                                       0 <= m_j <= 2^26
```

### One layer, for position `t`

`X` is the row that enters the layer. `g = floor(h * K / H)` is the group that head `h` belongs to.

```
n        = norm(X, gain1, Y1)
q', k'   = clip(linear(n, Wq), 8191), clip(linear(n, Wk), 8191)
v        = clip(linear(n, Wv), 32767)
Q, Kt    = turn(q', t), turn(k', t)

S[h][s]  = (sum_j Q[h][j] * K_s[g][j] * ms) >> 24                  for s = 0 ... t
top      = max_s S[h][s]
e_s      = expneg(min(top - S[h][s], 2^17 - 1))
a_s      = floor(e_s * 2^14 / sum(e))
Z[h][j]  = (sum_s a_s * V_s[g][j]) >> 14

XM_j     = clamp32(X_j + linear(Z, Wo)_j)

m        = norm(XM, gain2, Y2)
G, U     = clip(linear(m, Wgate), 32767), clip(linear(m, Wup), 32767)
P_i      = silu(G_i) * U_i
b        = max(0, bits(max|P_i|) - 15)
XO_j     = clamp32(XM_j + rsh(sum_i (P_i >> b) * Wdown[j][i] * m_j, shift - b))
```

- **`turn`** (rotary position) works on pairs inside a head. For `i < hd/2`, with `a = q'[i]`, `b = q'[i + hd/2]`, and the table row of position `t` holding `c_i` and `s_i` with 14 fraction bits: `Q[i] = (a*c_i - b*s_i + 8192) >> 14` and `Q[i + hd/2] = (b*c_i + a*s_i + 8192) >> 14`.
- **`silu(g)`**: `w = floor(2^45 / (2^30 + expneg(min(|g| << 4, 2^17 - 1))))`, and `w = 2^15 - w` if `g < 0`. The result is `(g * w) >> 15`.

### First and last step

- `Ein` and `Eout` are the tables for reading and writing words, with one row of weights per token. In some models they hold the same weights.
- The row entering layer 0 is `X_j = rsh(Ein[token][j] * m, shift)`, with the `m` and `shift` of that row.
- After the last layer, `n = norm(X, gain_final, Y_final)`. Token `v` scores `sum_i(n_i * Eout[v][i]) * m`, with the `m` of row `v`. The `shift` is the same in every row and is not applied: dividing by `2^shift` would give the model's usual scores, and leaves the order as it is. The next token is the one with the highest score, and the lowest number wins a tie.

## 3. The model's fingerprint

The weights are split into sections, and each section is a list of leaves:

| Section | Leaves, in order | Bytes of one leaf |
| :--- | :--- | :--- |
| 0 | `Ein`, one per token | weight row |
| 1 | `Eout`, one per token | weight row |
| 2 | turning table, one per position | `c` then `s`, `head / 2` numbers `i16` each |
| 3 | final norm, one | norm |
| 4 + l | for layer `l`: `gain1`, `gain2` | norm |
| | then all rows of `Wq`, `Wk`, `Wv`, `Wo`, `Wgate`, `Wup`, `Wdown` | weight row |

A **weight row** is `m i32`, `shift u32`, then the weights `i8`. A **norm** is `Y u32`, then `d` gains `i32` with 12 fraction bits.

- Leaf hash: `SHA-256(0x00 || leaf)`. Parent: `SHA-256(0x01 || left || right)`. A section with `n` leaves is a tree of depth `ceil(log2(n))`, and unused places hold 32 zero bytes.
- **Model id**: `SHA-256("starcast-model-1" || config || root_0 || root_1 || ...)`.

A device can check its own slice against the roots without downloading the rest of the model.

**Limits.** A device refuses to load a model that breaks one of these. They make sure that no sum in the rules leaves 64 bits and no attention score leaves 32 bits, whatever the numbers are.

| What | Limit |
| :--- | :--- |
| weight rows | `0 <= m <= 2^26`, `17 <= shift <= 62` |
| norms | `4 <= Y <= 20`, `\|gain\| < 2^24` |
| turning table | `\|c\|` and `\|s\|` at most `2^14` |
| `d` and `heads * head` | at most 16384 |
| `ff` | at most 24575 |
| `head * ms` | at most `2^27` |
| `layers`, `heads`, `head`, `positions`, `vocab` | at most 128, 256, 512, 4096 and `2^20` |

## 4. What a device signs

For every position a device computes these rows and hashes them with SHA-256. The **layer list** holds the hashes in this order, which is also the order in which they are computed:

| Entry | Count | What is hashed |
| :--- | ---: | :--- |
| `KC[g]` | `K` | the previous `KC[g]` of this layer (32 zero bytes at position 0), then `SHA-256(Kt[g])` |
| `VC[g][p]` | `K * parts` | the previous `VC[g][p]`, then part `p` of `Vt[g]` |
| `Q` | 1 | the row `Q`, all heads |
| `S[h]` | `H` | the `t + 1` scores of head `h` |
| `Z` | 1 | the row `Z`, all heads |
| `XM`, `G`, `U`, `XO` | 4 | each row |

Values are hashed in parts of 32 numbers, so `parts = ceil(head / 32)`, and the last part may be shorter. The order is `VC[0][0], VC[0][1], ..., VC[1][0], ...`. Both chains are built so that a proof stays small enough for one Stellar transaction, even at the last position.

```
layer hash   L_l = SHA-256(layer list)
body         B_t = SHA-256(device key || base || L_lo || ... || L_(hi-1))
work hash    D_t = SHA-256(in || out || B_t)
chain        C_t = SHA-256(C_(t-1) || D_t)                        C_(-1) = 32 zero bytes

sum          S_t = SHA-256(base || L_lo || ... || L_(hi-1))       sent along, not signed
```

- `in` is the hash of what the device received: the row `X`, or the token as `u32` for the slice that starts at layer 0.
- `out` is the hash of the row the device passes on, so it equals the last `XO`. The slice that ends with the last layer states the next token instead: the byte `1`, 27 zero bytes and the token as `u32`. If nobody asked for a next token at this position, it is 32 zero bytes.
- `base` is the hash of the row that enters the device's first layer. It equals `in`, except for the slice that starts at layer 0, where it is the hash of the word's row `X`.

The chains `KC` and `VC` tie every position to all the positions before it, so one position's list is enough to check any number in it.

**The key in the body.** What a device signs can be read by others, for example when it answers a question from a contract. Without the key, somebody could copy the hashes and sign them as their own work. With it, a copy is worth nothing: only somebody who did the work can make the body for another key, and whoever signs a body that they cannot open loses their stake as soon as they are asked (section 6). The key is public. So whoever did the same work can tell what an honest device must have signed, and can also answer for it.

**The sum.** Two devices that did the same work sign different bodies, but send the same sum. The person asking compares it. It covers every number of the slice, so a device cannot just pass on the results of another one: it does not know their sum. If two sums differ, the devices show the bytes behind their work hashes. A device whose own sum does not fit its bytes is sent away.

A device signs with Ed25519, once per message it sends, for the last position `t` in that message:

```
"starcast-swarm-1" || network id || contract id || session u64 || model id || lo u32 || hi u32 || t u32 || until u32 || C_t
```

It sends `in`, `out`, `B` and `S` of every position in the message along with it. A message holds at most 64 positions, because a device hears no accusation while its processor works on one. `until` is the last ledger at which the device can be called to show this work (section 6): 60 ledgers after the signature in a conversation, about five minutes on the public network, and `window` more for a question from a contract. The person asking takes nothing below half of those 60, because some see a new ledger later than others.

Two neighbours fit together when `out` of the first equals `in` of the second, for every position. The person asking sees both, so they notice a broken link at once. A device answers only for its own part: that `out` is what the rules give for `in`.

**Going back.** A message may start at an earlier position than the last one ended. The positions from there on are dropped, and the chain continues from the position before it. This is how guessed words that turn out wrong are taken back. The device still answers for what it signed, for dropped positions too. Until the `until` of that work has passed, it keeps everything it received, and what is left of every position: `in`, `out`, `base`, the lists, and the keys and values of all layers. That is about 2 KB per layer and position, and one position through one layer brings back any row from it. If a device had to let go of that, or if something in it does not fit what it signed, it works out everything again from what it received.

## 5. Money

All amounts are in the contract's payment token, USDC.

**A device's funds are its stake.** Everything a device earns goes into its funds inside the contract, and anyone may add to them (`stake`). So a phone can join with nothing and build its stake word by word. A device is known by its Ed25519 key and needs no Stellar account.

- `leave` asks for everything the device has at that moment. It needs the device's signature over `"starcast-swarm-w" || network id || contract id || number u64 || SHA-256(receiving address as XDR ScVal)`, where `number` counts how often the device has asked before.
- `take` pays that out once `window` ledgers have passed, no dispute against the device can go on (section 6), and no answer can fall because of it (section 7). Until then it can still be lost. `device` shows the last of these ledgers as `bound_until`, and as `behind` how much of the funds stands behind open answers.

**One signature pays everyone.** `start` opens a session with a deposit and a key that signs payments. After each message the person asking signs one list with the running total owed to each device:

```
"starcast-swarm-p" || network id || contract id || session u64 || number u64 || count u32 || (device key 32, total i128) * count
```

- Anyone can send a list to `pay`. It credits every device with what it is still owed, in the order of the list and as far as the deposit goes.
- A total never goes down, and an older list still counts. So a device that is missing from a newer list is paid with the last one that names it.
- The number of a session follows from the arguments of `start`: the first 8 bytes of the SHA-256 of their XDR, written as one `ScVal` vector, without the highest bit. So nobody can start exactly the same twice, even after the first session is over. A page that keeps its key takes a slightly different deposit each time.
- The list may gain devices at any time, so a device that drops out can be replaced in the middle of an answer. It holds at most 64. The contract refuses longer ones, so a device does not accept them either.
- A device stops working when what it is owed runs more than 1,024 positions ahead of the last list it received. If nobody sends in its list within a few minutes, it does so itself, because a closed page cannot do it any more. If the contract then pays less than the list promised, the device stops working for this session.
- A session is not tied to a model. The devices sign which model they ran, so a conversation can move to a bigger one when more devices join.
- `stop` ends the session. Devices have `window` ledgers to send in the last list, then `refund` returns the rest.
- Nobody pays for wrong numbers: `pay` skips a device that was proven wrong, and the refund returns that money. What a silent device is owed (section 6) is destroyed instead. Otherwise a person asking could save it by accusing a device that has just gone offline.

**Only whoever pays can hire.** The number of a session and the key that signs its payments stand in the contract, so anybody could name them. Then a stranger could have a device work until it has no patience left, and it would refuse the person who pays. So whoever wants to hire a device signs this with that key:

```
"starcast-swarm-j" || network id || contract id || session u64 || device key 32
```

A device looks at this signature before it does anything else. It counts for all work of this session at this one device. If the device shows it to others, they do not take it, because it does not name them.

**When a device can close its page.** Once the `until` of its last work has passed, no dispute against it is open, and somebody has sent in the last list that names it.

**How long the ledger remembers.** Every record stays for about 30 days after it was last written. After that it is archived, not lost: a transaction that names it brings it back. Whoever pays something in also pays for the contract itself, one more day at a time. A device that has to defend itself never does.

## 6. Catching a wrong number

Whoever wants to check runs the slice again from the rows it received and works out what the device should have signed. At the first position whose work hash differs it asks the device for the lists, and for the row behind the first entry that differs. Everything before that entry matches, so both sides agree on all of its inputs.

**`prove`** takes the whole case in one transaction: the signed statement, the lists, the row, and one number in it. The contract works out that number from the agreed inputs and the model's fingerprint. If the row says something else, the device loses all its funds. A quarter goes into the funds of the device that noticed, a quarter back into the session of the person who asked, and half is destroyed, so that a liar cannot get its stake back by catching itself. The accused does not have to take part.

**`check`** works out a number in the same way, whether the device was right or wrong, and moves no money. As a simulation it is free.

| Entry | What the contract computes | What it needs |
| :--- | :--- | :--- |
| word's row | one number of `X` | the token's leaf |
| `KC[g]`, `VC[g][p]` | one number of `Kt[g]` or `Vt[g]` | row `X`, `gain1`, one or two weight rows, the turning row |
| `KC[g]`, `VC[g][p]` | that the chain continues the one at `t - 1` | the lists of position `t - 1` |
| `Q` | one number | row `X`, `gain1`, two weight rows, the turning row |
| `S[h]` | the score for position `s` | row `Q`, the group's keys at `s`, the hashes of its keys after `s` |
| `Z` | one number | the scores of the head, one part of the group's values at every position |
| `XM` | one number | row `X`, row `Z`, one weight row |
| `G`, `U` | one number | row `XM`, `gain2`, one weight row |
| `XO` | one number | rows `XM`, `G` and `U`, one weight row |
| next token | that another token scores higher | the last row `XO`, `gain_final`, two token leaves |

A row of the wrong length loses at once. So does a `base` or `out` that differs from the hash it must equal.

**If the device will not show its lists or its row**, it can be made to. This is a dispute:

1. `accuse` shows the signed statement and names a position. The accuser puts down a bond. This works until the ledger `until`.
2. `show`: the lists of that position. `point` then names a layer and an entry, and `show` the row behind it. The word's row counts as entry number `entries` of layer 0.
3. The accuser now holds everything `prove` needs.

**How long each step takes.** One `turn` for every dispute that is open against the device when the step begins, and never less than the step before it. A deadline does not move once it is set. So a device that can explain one thing per `turn`, and always takes the most urgent one first, is never late, however many people accuse it at once. For that it brings in the weights of its slice once more, checks them, and takes one position through them (section 4). A device takes no slice for which that would take longer than a quarter of a `turn`, and it does nothing else while a dispute waits for it.

**How a dispute ends.** Anyone can call `late`:

- The device missed a deadline: it loses all its funds, and all of them are destroyed. Nobody gets a part, because it may be an honest device that has gone offline, and accusing one must not pay. The accuser gets the bond back.
- The accuser missed a deadline: half of the bond goes to the device and half is destroyed. Otherwise a device could accuse itself to play for time, and pay nothing.
- The device was caught in the meantime: the accuser gets the bond back at once.

Anyone may call `show`, and nobody has to ask the device. The rules have one right result and the device's key is public, so whoever has the inputs can work out the lists and rows of an honest device that is offline, and defend it.

Whoever finds a wrong number opens a dispute of their own, even if there is one already. That one may belong to a friend of the device who will give up.

**The number of a dispute follows from who accuses and from the claim.** It is the first 8 bytes of the SHA-256 of the XDR of both arguments of `accuse`, written as one `ScVal` vector. If disputes were counted, all accusations would need the same next number. But a transaction may only change records that it named before it was sent, so only the first one would get in. A liar could keep everybody out by having a friend accuse some other device right before each of them. The same dispute can come again once it is over.

### The bytes of a case

`accuse` takes the first part, the claim: `session u64 || lo u32 || hi u32 || t u32 || until u32 || device key 32 || signature 64 || p u32 || C_(p-1) 32 || D_p ... D_t || config 36 || roots`. Here `p` is the position in question and `t` the last one that was signed.

`prove` and `check` take more behind it: the bytes behind `D_p` (`in || out || base || layer lists`), the fault (`kind u32 || layer u32 || place u32 || index u32`), and what the contract needs to work out the number. A row that the device showed comes as `length u32 || bytes`, and a leaf comes with its path to the root.

| Kind | What it says | What follows |
| ---: | :--- | :--- |
| 0 | `base` or `out` is not the hash that it must equal | nothing |
| 1 | a number of the word's row is wrong | the shown row, the token `u32`, the leaf of `Ein` |
| 2 | a number of an entry is wrong | the shown row, then what is listed below |
| 3 | a chain does not continue the one at `p - 1` | the shown hash before it, the shown rest of the entry, then, if `p > 0`, `C_(p-2)` and the bytes behind `D_(p-1)` |
| 4 | the token `index` scores higher than the next token | the last row `XO`, `gain_final`, the leaves of `Eout` for the next token and for `index` |

| Entry | What follows the shown row in kind 2 |
| :--- | :--- |
| `KC`, `Q` | `X`, `gain1`, the weight rows of both numbers that turn together, the turning row |
| `VC` | `X`, `gain1`, the weight row |
| `S[h]`, for position `s = index` | `Q`, `KC` at `s - 1`, the keys at `s`, the hashes of the keys from `s + 1` to `p` |
| `Z` | `S[h]`, the part of the group's values at the positions `0` to `p` |
| `XM` | `X`, `Z`, the weight row |
| `G`, `U` | `XM`, `gain2`, the weight row |
| `XO` | `XM`, `G`, `U`, the weight row |

For the entries of a chain, the shown row starts with the hash before it. If a shown row has the wrong length, nothing follows it.

Every case has to fit into one Stellar transaction. For the models in section 9 that is so for any slice, even all layers at the last position (at most 109,880 bytes). The contract takes no answer to a question whose devices could not be proven wrong.

## 7. Questions from other contracts

There is exactly one right answer to a question, because the rules leave nothing to chance. So a contract can ask, and act on what comes back. Section 10 shows one that does.

1. `ask` stores the question as tokens, the longest answer allowed, the token that ends an answer early, a reward, and the stake that every device behind an answer must have. The stake has to be at least twice the reward, and nobody can change the reward later. `ask` can also name a contract that wants to hear the answer.
2. `answer` brings the tokens of the answer and, for every slice and position, `out` and `B` (the last slice only `B`). The contract rebuilds every work hash itself, so it checks all the links: from the question's tokens through every slice to the next token. Then it checks each device's stake and signature. No next token may be stated for a position inside the question. An answer has at most 32 slices, and at most 1,024 positions together with the question.
3. For `window` ledgers anyone can `prove` one of the devices wrong, or `accuse` it. A dispute about this answer that begins in this time keeps the device's part open until the dispute is over. If a device is caught while its part is open, also because of work for somebody else, the answer falls. Nobody is paid, and the question is open again.
4. `settle` splits the reward by the number of layers each device ran, and calls `on_answer(question, tokens)` on the contract that asked. If that call fails, the devices are paid all the same and it can be made again. That contract has to check who is calling and that it knows the question, because anyone can name it in `ask`.

**The number of a question follows from what is asked.** It is the first 8 bytes of the SHA-256 of the XDR of all arguments of `ask`, written as one `ScVal` vector, with the highest bit set. Sessions never have this bit, so the two never meet. If questions were counted, somebody could take the next number at the last moment, and everybody could read the question in the transaction that failed. Like this, the devices can sign before anybody else has seen the question, and a contract can ask and bring the answer in one transaction. Nobody can ask exactly the same twice, but another reward is enough to make it a new question. A device signs for such a number only if its own page worked it out, or if the question is in the ledger.

**Nobody can hide what an accuser needs.** Whoever brings an answer could send it through a contract of their own that puts the bytes together from scrambled parts. Then everybody could read the wrong words, and nobody could accuse anyone. So the contract keeps what each device signed until its part is final. `signed(question, part)` returns it as the first part of a case (section 6), for position 0 and without the model. Besides that, a checker only needs `question`, `answer_to`, the model's id in `session`, and the weights. It runs the layers of the first part on the question and the answer, works out the work hashes for the key of that device, and compares. If all are equal, it goes on with the next part. The first difference is the lie.

**Every open answer needs a stake of its own.** A device can work for many questions at once, but it can lose its funds only once. So its funds have to cover the stakes of all its open answers together. `device` shows this sum as `behind`. A stake is free again as soon as its answer is paid or replaced. If neither happens, because the answer fell and nobody brought a better one, it is free once `bound_until` has passed.

**An answer binds its devices.** Their funds stay in the contract until their part is final, even if they asked to leave before. Otherwise a device could stop an answer by leaving right before it arrives, and everybody could still read it in the failed transaction. A device is bound only by what it signed: an answer needs its signature for exactly this question, and cannot hold its funds beyond the `until` in it. Only a dispute can hold them longer.

**Why the stake is at least twice the reward.** Whoever brings down an answer with a device of their own loses at least half of a stake. The other half can go to friends, if the device convicts itself. So bringing down one answer never costs less than its reward. An asker saves nothing by reading an answer and then bringing it down, and nobody wins anything by blocking a better answer with a bad one. What a liar loses never changes the reward: the asker's quarter is there for `refund`.

`stop` and `refund` return the reward if nobody answers within `window` ledgers. After an answer fell, others always have a whole `window` for a better one first. Otherwise the asker could accuse a device that has just gone offline, and keep both the answer and the reward.

**A contract always hears how its question ended.** If a contract waits for the answer, the question ends on its own, as if the asker had called `stop` right after `ask`. If no right answer came in time, `settle` calls `on_answer` without any tokens.

**For whoever answers.**

- Answer questions of other contracts only with your own devices, or with devices of people you trust. A stranger's device can bring down the whole answer. That costs the stranger at least as much as the reward, but it leaves you unpaid.
- Stay until the answer is final, or make sure that somebody can show your work for you.
- Leave time for a second try. If an answer fails or comes too late, everybody can read it and nobody pays for it. So do not send it in the last ledgers before a question ends. Look at every device behind it right before: it needs a free stake for each of its slices, must not have asked to leave, and its `until` must be `window` ledgers away plus the time for a second try.
- Leave room for bytes and fees. Let the transaction write about 50 bytes more for each device than the simulation says, and offer a higher fee. The entry of a device grows when it asks to leave, and it may need new rent. An answer that replaces one that fell also names the devices behind that one, about 130 bytes for each.
- Call `settle` as soon as you can. It pays you, and it frees your stakes.
- Somebody may copy your answer and send it first. They cannot explain it, because the key of your device is in every work hash (section 4). Accuse them, which takes an account that can put down the bond, and once they are caught, bring your answer again.

**For whoever calls `settle`.** `settle(question, true)` also runs what the other contract does with the answer, and you pay for that. So only do it for contracts you know, set a limit for the fee, and never sign an authorization for more than this one call. `settle(question, false)` pays the devices and calls nobody.

The bytes of an answer: `config 36 || roots || count u32 || tokens u32 * count`, then for each slice `hi u32 || until u32 || device key 32 || signature 64`, then for each slice and position `out 32 || B 32`. The last slice has only `B`.

## 8. Finding each other

Devices meet through the contract. `say(room, posts)` stores nothing. It emits one event for each post (up to 32, together at most 8,192 bytes), which any Stellar RPC server will hand out. Whoever waits for others has a door, a key pair made for this. In the public lobby, a device announces its door, what it can offer and until when that counts, signed with its key. For a private room, the key of the door is in the link or QR code, behind the `#`, which browsers never send anywhere.

An announcement counts for 150 seconds and is renewed after 75. A goodbye, signed together with it, goes out when the page is closed. Anybody can post devices that do not exist. So whoever looks for help asks the contract which of them have a stake, calls only those that the next model has a use for, and picks among them at random.

Two posts open a connection, or a single one with the code on a screen. The caller posts a key made for this meeting and a sealed note: who it is, its signature and how to reach it. The other device posts a sealed note of the same kind to that key. Only these two can read the notes, so nobody else learns an internet address or gets in between. On the open connection, each side first shows a proof that only the two can know. After that, the numbers travel straight between the devices.

**What a QR code holds besides the link.** It says how to reach the device inside its own network, never an outside address, and it holds the secret of a gift. A phone in the same network answers that in its call, so one post is enough. The gift is two Stellar accounts with one stake and the fees of a call, with keys made from the secret by HKDF-SHA-256. There are gifts only where money is for tests. The phone takes the secret out of the address bar first and keeps it in memory only. The first phone gets the gift. Then a new code appears, and the old one works like the link. A guest who lies loses the host's gift and no money of its own, so its work is checked like every stranger's.

Public servers of Cloudflare and Google tell a device its own address, and nothing else passes through them. The devices of a swarm see each other's internet addresses. Most VPNs, some mobile networks and many company networks do not allow direct connections. There is no relay, and the page says so.

## 9. Where a model comes from

No server of ours is needed. A device downloads the parts of its own slice from the page where the model is published, turns them into whole numbers itself, and compares the result with the fingerprint. Anyone can repeat this.

| | Tiny stories | SmolLM2 135M | SmolLM2 360M | MiniCPM5 1B |
| :--- | ---: | ---: | ---: | ---: |
| `d` | 64 | 576 | 960 | 1536 |
| `layers` | 5 | 30 | 32 | 24 |
| `heads`, `groups`, `head` | 8, 4, 8 | 9, 3, 64 | 15, 5, 64 | 16, 2, 128 |
| `ff` | 172 | 1536 | 2560 | 4608 |
| `vocab` | 512 | 49152 | 49152 | 130560 |
| `positions` | 1024 | 1024 | 1024 | 1024 |
| `ms` | 370728 | 131072 | 131072 | 92682 |
| `theta` | 10000 | 100000 | 100000 | 5000000 |

The files are at huggingface.co:

- **Tiny stories**: `karpathy/tinyllamas`, commit `0bd21da7698eaf29a0d7de3992de8a46ef624add`, file `stories260K/stories260K.bin`, SHA-256 `b0a507e7ad0f626624f17112325e66691f9076d622e1d3274d103d00299f2696`. Model id `35bf2cc5d4e1d2d13d7465b5679da7e4835de17eec2c2b91f714a61d24466c1f`.
- **SmolLM2 135M**: `bartowski/SmolLM2-135M-Instruct-GGUF`, commit `09816acd5d99df7be770d85ea30822623dab342c`, file `SmolLM2-135M-Instruct-Q8_0.gguf`, SHA-256 `5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83`. Model id `dd70003eacf3e94807dd3c5d142e92e233f94a423a0497afc2e206b98bd81095`. Its maker, Hugging Face, publishes no such file. This one holds the same numbers as that of another publisher (`unsloth/SmolLM2-135M-Instruct-GGUF`, commit `9e6855bc4be717fca1ef21360a1db4b29d5c559a`).
- **SmolLM2 360M**: `HuggingFaceTB/SmolLM2-360M-Instruct`, commit `a10cc1512eabd3dde888204e902eca88bddb4951`, file `model.safetensors`, SHA-256 `e6bffe7435d7ddc10fd3b9a9efd429dafbacb1cb17015fb5562664e7532bf86e`. Model id `a07a6ccf83ea76a5caec34a2ed352975e17d162b89280e3c9014ce214c8c5659`.
- **MiniCPM5 1B**: `openbmb/MiniCPM5-1B-GGUF`, commit `5385560dd3e232bcc3577fd9442c332cad2facbd`, file `MiniCPM5-1B-Q8_0.gguf`, SHA-256 `0dc7638539067268774c275a14a6ec9c7e01f7eeb2cff606c8590361fa527e4c`. Model id `9aeb256e1baf1672e8b00ff0411dc409b0a37b586f5548d0790d0095100b6aab`.

The files of the 135M and the 1B have 8 bits for every number and are half as big as the originals. The 360M gave worse answers from such a file, so it is made from the original.

The words are not part of the model id. Those of SmolLM2 are in `tokenizer.json` of `HuggingFaceTB/SmolLM2-135M-Instruct`, commit `12fd25f77366fa6b3b4b768ec3050bf629380bac`, SHA-256 `9ca9acddb6525a194ec8ac7a87f24fbba7232a9a15ffa1af0c1224fcd888e47c`. Those of MiniCPM5 are in `tokenizer.json` of `openbmb/MiniCPM5-1B`, commit `ac83f813ba7da263c51a9f3ec37c2072597e54af`, SHA-256 `3e065a558a034185fe299917b398685c1facd0169a9eea1e629eb30c171fed81`.

`ml/whole_ai.py convert` does everything below. It takes a `.gguf` file, the `.bin` file of the tiny model, or a folder with `model.safetensors` and `config.json`, and writes the model id to `model.json`.

### Where the numbers are

The 360M is a `.safetensors` file. It starts with the length of its header (`u64`) and the header (JSON). `data_offsets` in the header count from the end of the header. The numbers are BF16, the upper half of an `f32`.

The 135M and the 1B are GGUF files, version 3, of the kind `Q8_0`. A description of all tables comes first. The numbers start at byte 1,785,952 in the file of the 135M and at byte 5,135,744 in that of the 1B, one table right after the other. A norm is a list of `f32`. In all other tables, 32 numbers of a row share a scale and take 34 bytes: the scale as an `f16`, then every number as an `i8`.

All names end in `.weight`. Those of a layer start with `model.layers.{l}.` in the first file and with `blk.{l}.` in the other two.

| Section | Table in the 360M | Table in the 135M and the 1B |
| :--- | :--- | :--- |
| 0 | `model.embed_tokens` | `token_embd` |
| 1 | `model.embed_tokens` again | `output`. The 135M has none and uses `token_embd` again |
| 3 | `model.norm` | `output_norm` |
| 4 + l, norms | `input_layernorm` (`gain1`), `post_attention_layernorm` (`gain2`) | `attn_norm` (`gain1`), `ffn_norm` (`gain2`) |
| 4 + l, rows | `self_attn.` with `q_proj`, `k_proj`, `v_proj`, `o_proj`, then `mlp.` with `gate_proj`, `up_proj`, `down_proj` | `attn_q`, `attn_k`, `attn_v`, `attn_output`, `ffn_gate`, `ffn_up`, `ffn_down` |

The GGUF files have their tables in this order:

- **135M**: `token_embd`, then the layers sorted as words (0, 1, 10, 11, ... 19, 2, 20, ...), each with `attn_norm`, `ffn_down`, `ffn_gate`, `ffn_up`, `ffn_norm`, `attn_k`, `attn_output`, `attn_q` and `attn_v`, and at the end `output_norm`.
- **1B**: `output`, `output_norm`, `token_embd`, then the layers 0 to 23, each with `attn_k`, `attn_norm`, `attn_output`, `attn_q`, `attn_v`, `ffn_down`, `ffn_gate`, `ffn_norm` and `ffn_up`.

The tiny model has another format: seven `i32` (`d`, `ff`, `layers`, `heads`, `groups`, `vocab`, longest text), then all numbers as `f32`. First comes `Ein`, then `gain1` of all layers, then in the same way `Wq`, `Wk`, `Wv`, `Wo`, `gain2`, `Wgate`, `Wdown`, `Wup`, and then the last gains. The rest is not used. `Eout` is `Ein`.

In `Wq` and `Wk` of the tiny model and of the GGUF files, numbers that turn together are neighbours: rows `2i` and `2i + 1` of a head become rows `i` and `i + head/2`. In the 360M they are in this order already.

### What becomes of them

Everything is calculated in `f64`, and `round` takes halves to the even neighbour.

- **Numbers that have 8 bits already** cannot stay as they are: in the file 32 of them share a scale, and here a whole row does. First each is multiplied by its scale. An `f32` holds that product exactly. The products are the published weights `w`, and they are rounded again like those of any other file.
- **Norm**, from the published gains `g`: `Y` is the largest number from 4 to 20 with `d * max|g_i|^2 * 4^Y <= 32767^2`, and `gain_i = round(g_i * 2^12)`.
- **Weight row**, from the published weights `w`: with `s = max|w_i| / 127`, the weights are `round(w_i / s)`. The scale is `f = s * 2^(out - in)`, with the fraction bits from the table below. `shift = min(62, 26 - e)`, where `2^(e-1) <= f < 2^e`, and `m = round(f * 2^shift)`. A row of zeros has `m = 0` and `shift = 62`.
- In section 1 all rows have the same `shift`, the one that belongs to the largest `f`.
- **Turning table**: `c_i = round(2^14 * cos(a))` and `s_i = round(2^14 * sin(a))` with `a = t * theta^(-2i / head)`, for position `t` and `i < head/2`.

| Rows of | in | out |
| :--- | ---: | ---: |
| `Ein` | 0 | 12 |
| `Eout` | `Y_final` | 0 |
| `Wq`, `Wk` | `Y1` | 8 |
| `Wv` | `Y1` | 10 |
| `Wo` | 10 | 12 |
| `Wgate`, `Wup` | `Y2` | 8 |
| `Wdown` | 16 | 12 |

Maths libraries can differ in the last digit of `sin`, `cos` and powers. For these four models the rounded tables of Python, NumPy and the engine are equal.

### Where a device looks

1. In the browser's own cache, where every section is stored under its root. If another worker of the same browser is fetching the section, the device waits for it.
2. At mirrors, which are plain folders with converted sections: `<section>-<n>.bin`, 20,000,000 bytes each, the last one shorter. The first one is `/models/` on the site itself, where the tiny model is, and the second one is `https://starcast.0ai.run/models/`. Others can be named when the page is built.
3. At huggingface.co, where it asks only for the byte ranges of its slice, at the commit above.

No place is trusted. The engine checks every section against its root. If one does not match, the device throws it away and asks the next place.

## 10. Dares

"Make the AI say *marigold* without using the word. This contract pays you 5 USDC if it does."

`contracts/starcast-dares` is a small contract that asks the swarm and acts on the answer. Somebody puts up a prize for whoever gets an AI to say something. Players look for a text that does it on their own devices, as often as they like and for free. Whoever has found one shows it, the contract reads the reply, and pays. Nobody decides.

**A dare** never changes after `open`. It names the model, the tokens that the AI reads before and after the player's text, how long that text may be and which tokens it may use, how long the reply may be, and the token that ends it early. It also says what a note costs, and what every device behind a reply can lose. A player wins if one of its `goals` stands in the reply. A goal is a row of tokens, not of letters. So the owner lists every way to write the word that should count, for example with and without a space in front, and does not let players use these tokens or parts of them.

1. `note` takes a place in line for a text that nobody can read yet. It stores only a hash, the SHA-256 of the XDR of `(dare, player, text, salt)`, and costs a fee.
2. `claim` shows the text within 24 ledgers, about two minutes. It asks the swarm what the AI says to it, and brings the answer along, signed by the player's own devices. From here on section 7 applies: for `window` ledgers anybody can check the reply.
3. `settle` in the swarm tells the contract what the AI said. The contract writes down whether a goal stands in it.
4. `collect` pays the prize to the player with the first right note.

Anyone can call `settle` and `collect`, so the winner's page does not have to be open for that.

**Why a note comes first.** Everybody can read a claim, even before it is in the ledger. Without a note, somebody could change one word of the text and be faster. So only the order of the notes counts, no matter whose answer is final first. A later winner waits until every note in front is over: it won, it lost, or its time ran out.

**Why the fee is destroyed.** If the owner got it, they could note a text of their own every two minutes for free, and always be in front of whoever finds one. The prize can be at most a hundred times the fee, so doing that for a day costs seven prizes. An honest player knows the reply before the note, and pays the fee once.

**Why the prize is at most half of the stake.** The player answers with their own devices, so the reward does not matter to them. A false win brings the whole prize if nobody notices it. If somebody does, the device that lied loses its stake, but it can save half of that by convicting itself. So the stake follows the prize, also when somebody adds to it. With a stake of twice the prize, a false win stops paying as soon as somebody checks every second claim. The owner can ask for more: with four times the prize every third is enough, and with ten times every sixth.

**Somebody has to check.** A stake makes trying expensive, but one false win is enough to find out whether anybody is there. If nobody accuses it, the same player can go on with every other dare. So whoever puts up a prize keeps a page open that has the model and checks every claim.

**And somebody has to defend.** The owner of a dare can accuse the devices behind a true claim as well. If nobody shows the work in time, the devices lose their stakes and the claim falls. Then only the same reply from other devices can still save it, for one `window`. So a player stays until the claim is decided. Whoever has worked out the same reply can also defend it, because there is only one right answer (section 6).

**`close`** takes a dare back. It still takes notes for one `window`, so whoever has just found a text does not come too late. What was noted before the end still counts. Once no note can win any more, `collect` returns the prize to the owner.

**For your own contract.** Whoever wants to use the swarm can start from this one. What matters:

- Set the stake by what a wrong answer could bring somebody, and make it at least twice as much. The reward has nothing to do with it.
- In `on_answer`, make sure that the swarm is calling and that the question is one of yours. Anybody can ask something and name your contract.
- Only write down the answer there, and move money in another call. Then nobody can make it fail.
- Be ready for an answer without tokens. It means that nobody brought a right one in time.
- Let nobody gain by being first with something that others can read.

**What fits.** What the AI reads and says can have 1,025 tokens together, and so can all goals. The answer has to fit into the transaction of the claim, at most 132,096 bytes. For every position it takes `64 * slices - 32` bytes. With a short text of the player, two slices are always fine, three up to about 750 positions, and five up to about 420. Before you send a claim, simulate it: if the swarm refuses the answer, the claim fails, but everybody can read the text.

**Attacks that we tried.** A small model of both contracts played 590,000 games in which a cheating player, a cheating owner and their friends work together. With all rules, and with somebody who checks and defends, they never gained anything and nobody else lost anything. Then we took out seven of the rules, one at a time, and each time the search found a way to gain something or to harm somebody. It only plays with the rules of the contracts, not with the network. The attack in the last line was found in a review of the code, and tried with the built contracts.

The table is for a stake of two prizes, a note that costs 1 % of the prize, and a bond of 8 %.

| Attack | What it brings | What it costs | When it stops paying |
| :--- | :--- | :--- | :--- |
| Claim a reply that the AI never gave | the prize | 1 to 1.5 prizes if somebody proves it | if somebody checks at least every second claim. With a stake of four prizes every third is enough, with ten every sixth |
| Do that once to see whether anybody checks, then go on with other dares | nearly all prizes, if nobody does | the same, but only once | with three dares if somebody checks in three of four cases, with ten in nine of ten |
| Send so many false claims that a page misses one | the prize of that one | 1 % of a prize for each claim, and the stakes of all that are caught | a page checks about 60 to 120 claims in 120 ledgers, so it takes about one prize for each page that checks |
| Copy the text out of somebody's claim | nothing | a note | the order of the notes counts |
| Fill the line with notes | 24 ledgers of delay for each | 1 % of the prize for each, so seven prizes for a day | it never pays |
| Accuse a right reply while the player is away | the owner keeps the prize, and the devices lose their stakes | the bond, if somebody shows the work | if somebody defends in 93 of 100 cases |
| Accuse a device of one's own to gain time | four `turn` for each dispute | half a bond for each | it only delays, and only if it begins within `window` |
| Hide the bytes of a wrong answer from accusers | nothing | | the contract keeps what was signed (section 7) |
| Put one stake behind many false claims | nothing | | every open answer needs a stake of its own (section 7) |
| Accuse some other device right before each honest accusation | the prize of a false claim | 0.04 XLM for each honest try | since numbers follow from the content (section 6). Before, 25 of 25 honest tries failed |

## 11. What this does not protect against

- Every device that helps can read what is asked and what is answered: the first and the last one directly, the others with some effort from the rows that pass through them. Do not send secrets.
- A device can leave at any time. It is not punished for that, it just stops earning. But if it leaves before `until`, or while a dispute against it is open, somebody else has to answer for it. Otherwise it loses its funds. Nobody earns anything by accusing such a device, but somebody may save a prize or a reward by it.
- The contract knows the answer came from this model. It does not know whether the answer is true.
- Somebody has to check. Checking needs the slice's weights and about as much work as one device did.
- A device with no funds has nothing to lose yet, and one that is about to be caught can save half of its funds by catching itself first, with a second device and a session of its own. So count half of what a device has before you trust it with something that matters.
- The person asking could sign separate lists that promise different devices more than the deposit holds. The contract then pays whoever sends a list in first. So devices do not wait long with theirs, and never work far ahead of the last list.
- A stake only keeps liars away if somebody checks. One wrong answer is enough to find out whether anybody does. If nobody accuses it, the same person can go on with every other question. So whoever lets money depend on an answer keeps at least one page open that has the model.
- Somebody with enough money can fill the ledger for a while, so that no accusation, no proof and no claim gets in. By the limits of the network (297,000 bytes written in each ledger), that takes about 0.013 XLM for each ledger, plus three times what the others bid for a place. We worked this out, but did not try it. A page that never bids more than 0.01 XLM could be kept out for 120 ledgers for about 5 XLM. So ours offers three times as much with every try, from 0.01 up to 0.81 XLM. That costs nothing as long as there is room, because then everybody pays the smallest fee. For a high prize it should be more. A longer `window` helps as well. On Testnet all of this money is free, so nothing there is really expensive.
- Places in line need an order, so notes are counted. If two notes arrive for the same ledger, both need the same next number, and only the first gets in. So somebody can make another person's note fail by paying for one of their own right before it. That costs a whole note each time, and the other person tries again. A client can make this 30 times as expensive by also naming the next 30 places when it sends a note. Ours does not do that yet. `open` has the same limit, but no money is at risk there.
- Whoever puts up a dare may already know a text that wins. When they see somebody's note on its way, they can quickly send notes of their own, and the network shuffles everything that arrives for the same ledger. If a note costs 1 % of the prize, nine of them keep the prize in nine of ten cases. The owner earns nothing by that, because they could have kept the prize in the first place. But the player goes away with nothing. The more a note costs, the less this pays, and at half of the prize it no longer does.
- Two pages can only agree on an answer if they have the same model. Whoever cannot check its weights against the fingerprint (section 3) should neither play for a prize nor accuse anyone.
