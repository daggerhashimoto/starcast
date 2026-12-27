/** Inputs for every operation, valid and broken. */

import { createRequire } from "node:module";
import { chunksOf, changeText, damage, raw, toText } from "./random.mjs";
import { P } from "./typescript.mjs";

const { StrKey } = createRequire(new URL(".build/src/", import.meta.url))("@stellar/stellar-sdk");

export const NETWORK = "Test SDF Network ; September 2015";
export const NOW = 1_800_000_000;
const PRIME = 2n ** 255n - 19n;
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const little = (n) => Buffer.from(n.toString(16).padStart(64, "0"), "hex").reverse();
const fromLittle = (bytes) => BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`);

const FINISH = ["stop", "length", "tool_calls", "content_filter", "error"];
/** y of the points of small order, each also as it is above the prime, if that fits. */
const SMALL_ORDER = ["26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"]
  .map((text) => fromLittle(Buffer.from(text, "hex")))
  .concat([0n, 1n, PRIME - 1n, PRIME, PRIME + 1n]);
/** u of the points of small order of Curve25519 and of its twist. */
const LOW_U = [325606250916557431795983626356110631294008115727848805560023387167927233504n]
  .concat([39382357235489614581723060781553021112529911719440698176882885853963445705823n])
  .concat([0n, 1n, PRIME - 1n, PRIME, PRIME + 1n]);

const HOSTS = `example.com EXAMPLE.com example.com. example.com.. localhost LocalHost. a.localhost x.local x.lan x.home.arpa home.arpa
  intranet metadata metadata. metadata.google.internal foo.internal internal metadata.goog metadata.azure.com 127.0.0.1 127.1 127.0.0.1.
  2130706433 0x7f.1 0x7f000001 0177.0.0.1 10.0.0.1 10.255.255.255 11.0.0.0 172.16.0.1 172.32.0.1 192.168.1.1 192.169.0.1 169.254.169.254
  100.64.0.1 100.100.100.200 100.128.0.0 0.0.0.0 0.0.0.1 198.18.0.1 198.20.0.1 224.0.0.1 240.0.0.1 255.255.255.255 8.8.8.8 1.2.3.4.5
  256.1.1.1 08.8.8.8 [::1] [::] [fe80::1] [febf::1] [fec0::1] [fc00::1] [fdff::1] [fd00:ec2::254] [ff02::1] [2001:db8::1]
  [::ffff:127.0.0.1] [::ffff:169.254.169.254] [::ffff:8.8.8.8] [::ffff:a9fe:a9fe] [::127.0.0.1] [64:ff9b::7f00:1] [::1%25lo0] [::1
  bücher.example xn--bcher-kva.example １２７.0.0.1 ⓛocalhost a_b.example a..b -a.example %6cocalhost ex%20ample.com a.b.c.d.e`
  .split(/\s+/);

const CIPHERTEXTS = ["", "AAAA", "AAAAAAAAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAAAA=", "AAAAAAAAAAAAAAAAAAAAAA==", "AAAAAAAAAAAAAAAAAAAAAB=="];

export function* makeCases(random, count) {
  const signer = () => P.Ed25519Signer.fromSeedHex(random.hex(32));
  const contract = StrKey.encodeContract(random.bytes(32));
  const domain = P.createWireDomain(NETWORK, contract);
  const account = () => StrKey.encodeEd25519PublicKey(random.bytes(32));
  const address = () => (random.chance(0.5) ? account() : StrKey.encodeContract(random.bytes(32)));
  const requestId = () => random.pick(["req_00000001", "a-b_c-D9", random.hex(32), random.hex(4)]);
  const rates = () => {
    const rate = () => random.pick([0, 1, random.below(1_000), random.below(100_000), 1_000_000_000]);
    return { input: rate(), output: rate(), cache_read: rate(), cache_write: rate() };
  };
  const pricing = () => ({
    ...rates(),
    ...random.pick([{}, { long_context_threshold: 0 }, { long_context_threshold: 1 + random.integer(200_000), long_context: rates() }]),
  });
  const usage = () => {
    const tokens = () => random.pick([random.integer(10_000_000), random.integer(1_000_000_000)]);
    const fields = { input_tokens: tokens(), cache_read_tokens: tokens(), cache_write_tokens: tokens(), output_tokens: tokens(), reasoning_tokens: tokens() };
    return fields;
  };
  const json = () => {
    const depth = random.below(4);
    const make = (left) => {
      if (left === 0 || random.chance(0.3)) return random.pick([null, true, random.integer(2 ** 53 - 1), -random.below(9_999), random.text(), random.text()]);
      const items = Array.from({ length: random.below(5) }, () => make(left - 1));
      if (random.chance(0.4)) return items;
      return Object.fromEntries(items.map((item) => [random.pick([random.text(), String(random.below(20)), "b", "a", "B", "constructor", "4294967295", "4294967294", "-1", "01"]), item]));
    };
    return make(depth);
  };
  const block = () =>
    random.pick([
      { type: "text", text: random.text() },
      { type: "text", text: random.text(), cache_breakpoint: true },
      { type: "image", media_type: "image/svg+xml", data: "iVBORw0KGgo=" },
      { type: "reasoning", text: random.text(), signature: random.text() },
      { type: "tool_call", id: "call_1", name: "read_file", arguments: '{"path":"a"}', cache_breakpoint: random.chance(0.5) },
      { type: "tool_result", tool_call_id: "call_1", content: random.text(), is_error: random.chance(0.5) },
    ]);
  const request = () => {
    const all = {
      tools: [{ name: "read_file", description: random.text(), parameters: { type: "object", properties: json() }, strict: true }, { name: "b", parameters: {} }],
      tool_choice: random.pick(["auto", "none", "required", { name: "read_file" }]),
      parallel_tool_calls: random.chance(0.5),
      response_format: random.pick([{ type: "text" }, { type: "json_object" }, { type: "json_schema", name: "x", schema: { a: json() }, strict: false }]),
      reasoning_effort: random.pick(["low", "medium", "high", "max"]),
      temperature: random.pick([0, 0.7, 1, 2, 1e-7, 0.1 + 0.2, 1.9999999999999998]),
      top_p: random.pick([0, 0.95, 1, 1e-21]),
      seed: random.integer(2 ** 53 - 1),
      stop: ["\n\n", random.text() || "x"],
    };
    const messages = Array.from({ length: 1 + random.below(3) }, () => ({
      role: random.pick(["system", "user", "assistant", "tool"]),
      content: Array.from({ length: random.below(3) }, block),
    }));
    return {
      request_id: requestId(),
      service_id: random.pick(["qwen3-30b", "a/b:c@d", "ü"]),
      messages,
      max_output_tokens: 1 + random.below(10_000_000),
      ...Object.fromEntries(Object.entries(all).filter(() => random.chance(0.4))),
    };
  };
  const delta = () =>
    random.pick([
      { type: "delta", text: random.text() },
      { type: "delta", reasoning: random.text() },
      { type: "delta", reasoning_signature: random.text() },
      { type: "delta", tool_call: { index: random.below(3), id: "call_1", name: "f", arguments: random.text() } },
      { type: "delta", tool_call: { index: 0, arguments: "{}" } },
    ]);
  const receipt = (seller) =>
    P.signReceipt(seller, {
      receipt_version: 1,
      request_id: requestId(),
      channel_id: random.hex(32),
      seller_ed25519_pk: seller.publicKeyHex,
      service_id: "qwen3-30b",
      seq: String(1 + random.below(1_000)),
      usage: usage(),
      pricing_nusd: pricing(),
      turn_nusd: String(random.integer(2 ** 53 - 1)),
      cumulative_nusd: "170141183460469231731687303715884105727",
      cumulative_amount_stroops: "1701411834604692317316873037158841058",
      request_hash: random.hex(32),
      response_hash: random.hex(32),
      finish_reason: random.pick(FINISH),
      issued_at_unix: NOW,
    });
  const event = () =>
    random.pick([
      delta,
      delta,
      () => ({ type: "usage", ...usage() }),
      () => ({ type: "done", finish_reason: random.pick(FINISH), ...(random.chance(0.3) ? { enclave_sig: "sig" } : {}) }),
      () => ({ type: "receipt", receipt: receipt(signer()) }),
      () => ({ type: "error", error: { code: "provider_failed", message: random.text(), retryable: random.chance(0.5) } }),
      () => ({ type: "error", error: { code: random.pick([null, 5, 1.5, true, ["a", [null, 2]], {}, "x"]), message: random.pick([null, -0, 1e21, 1e-7, [], [[]], { a: 1 }]) } }),
    ])();
  const offering = () => ({
    service_id: random.pick(["qwen3-30b", "a/b:c@d", "llama_4"]),
    aliases: random.pick([[], ["qwen"], ["a", "a"]]),
    protocols: ["openai-chat", "anthropic-messages"].slice(random.below(2)),
    modality: "text",
    verification_tier: "community",
    context_length: 1 + random.below(100_000_000),
    max_output_tokens: 1 + random.below(10_000_000),
    pricing_nusd: pricing(),
    ...(random.chance(0.3) ? { supports_tools: random.chance(0.5) } : {}),
    ...(random.chance(0.3) ? { supports_reasoning: random.chance(0.5) } : {}),
    ...(random.chance(0.3) ? { hardware_hint: { gpu: "L4", vram_gb: 24, quantization: random.pick(["int8", null]) } } : {}),
    ...(random.chance(0.3) ? { verification_tier: "tee_e2ee", tee_attestation_url: "https://tee.example/quote/" } : { tee_attestation_url: null }),
  });
  const manifest = () => {
    const seller = signer();
    const isDirect = random.chance(0.4);
    const unsigned = {
      manifest_version: 2,
      seller_address: seller.stellarAddress,
      seller_ed25519_pk: seller.publicKeyHex,
      settlement_chains: ["stellar-testnet"],
      endpoint_mode: isDirect ? "direct" : "tunnel",
      tunnel_id: isDirect ? null : P.tunnelIdFor(seller.publicKeyHex),
      endpoint_url: isDirect ? random.pick(["https://seller.example/base/", "http://127.0.0.1:8080", "http://seller.example"]) : null,
      ...(random.chance(0.5) ? { encryption_x25519_pk: random.hex(32) } : {}),
      offerings: [offering(), ...(random.chance(0.2) ? [offering()] : [])],
      issued_at_unix: NOW + random.pick([0, 0, 0, -60, 60, 61, -299, -300, -301]),
      ttl_sec: random.pick([300, 300, 30, 900]),
      ...(random.chance(0.2) ? { of_a_newer_version: json() } : {}),
    };
    // Signed after the damage, so that not all of it ends as a wrong signature.
    const text = random.chance(0.6) ? damage(random, unsigned) : toText(unsigned);
    const parsed = JSON.parse(text);
    try {
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const { sig } = P.signManifest(seller, parsed);
        return text === "{}" ? text : `${text.trimEnd().slice(0, -1)},"sig":"${sig}"}`;
      }
    } catch {
      // It holds a fraction, which nobody can sign.
    }
    return text;
  };
  const wireAuth = () => {
    const buyer = signer();
    const u64 = () => random.pick([0n, 1n, 2n ** 53n + 1n, 2n ** 64n - 1n]);
    const amount = () => random.pick([0n, 1n, 12_345_678n, 2n ** 127n - 1n]);
    const ledger = () => random.pick([0, 1, 1_000, 2 ** 32 - 1]);
    const channelIdHex = random.hex(32);
    const [op, auth] = random.pick([
      () => {
        const fields = { buyer: address(), seller: address(), channelIdHex, channelSaltHex: random.hex(16), maxAmountStroops: amount() };
        Object.assign(fields, { deadlineLedger: ledger(), sessionTtlLedgers: ledger(), reserveNonce: u64() });
        return ["reserve", P.reserveAuthToJson(domain, P.signReserveAuth(buyer, domain, fields))];
      },
      () => {
        const fields = { channelIdHex, newReservedStroops: amount(), deadlineLedger: ledger(), seller: address() };
        return ["topup", P.topUpAuthToJson(domain, P.signTopUpAuth(buyer, domain, fields))];
      },
      () => {
        const fields = { channelIdHex, seq: u64(), cumulativeAmountStroops: amount(), usageHashHex: random.hex(32), receiptHashHex: random.hex(32) };
        return ["voucher", P.spendingAuthToJson(domain, P.signSpendingAuth(buyer, domain, fields))];
      },
    ])();
    return [op, NETWORK, random.chance(0.02) ? account() : contract, damage(random, auth), buyer.publicKeyHex];
  };
  const turn = () => [random.hex(32), random.hex(32), random.hex(32), random.hex(32), random.hex(32), requestId(), random.hex(32)];
  const turnOf = (args) => {
    const [reqKey, resKey, , errKey] = args.slice(0, 4).map((key) => Buffer.from(key, "hex"));
    return { reqKey, resKey, errKey, context: { channelIdHex: args[4], requestId: args[5], sellerEd25519Pk: args[6] } };
  };
  /** Changes one thing that a tag covers, or nothing. */
  const otherTurn = (args) => {
    if (random.chance(0.5)) return args;
    const at = random.below(args.length);
    return args.map((arg, i) => (i !== at ? arg : i === 5 ? "another_request" : random.hex(32)));
  };
  const refusalBody = (args) => {
    const code = random.pick(["voucher_required", "overloaded", "é\ud800", "encryption_key_rotated"]);
    const details = { message: random.pick([random.text(), null, 5]), receipts: [receipt(signer())], more: json() };
    const sealed = args && P.encryptErrorDetails(turnOf(args).errKey, turnOf(args).context, code, details, random.bytes(12), 256);
    const error = { code, message: random.text(), retryable: random.chance(0.5), ...(sealed ? { e2ee: sealed } : details) };
    return Buffer.from(damage(random, { error }));
  };
  const frame = () =>
    random.pick([
      () => {
        const node = signer();
        const hello = { type: "hello", seller_ed25519_pk: node.publicKeyHex, nonce: random.hex(32), audience: random.text() || "d.example:443", issued_at_unix: NOW };
        return P.signHello(node, hello);
      },
      () => ({ type: "response_head", id: 1 + random.below(99), status: 200 + random.below(400), headers: headers() }),
      () => ({ type: "response_chunk", id: 1, data: random.text() }),
      () => ({ type: "response_end", id: 1 }),
      () => ({ type: "response_error", id: 1, message: random.text() }),
      () => ({ type: "challenge", nonce: random.hex(32) }),
      () => ({ type: "welcome", tunnel_id: "node_1", max_streams: 64, ping_interval_ms: 20_000 }),
      () => ({ type: "request", id: 1, op: random.pick(["infer", "voucher", "close"]), headers: headers(), body: random.text() }),
      () => ({ type: "cancel", id: 1 }),
    ])();
  const headers = () => ({ "Content-Type": "a", accept: random.text(), ACCEPT: "b", "İΣ": "c", "AΣ\ud800ΑΣ Σ": "s", "10": "d", X: "e" });
  const url = () => {
    const parts = [random.pick(["https", "https", "http", "HTTPS", "ftp", "file", "ws", ""]), random.pick(["://", "://", "://", ":", ":/", ":\\\\"])];
    parts.push(random.pick(["", "", "", "", "user@", "user:pass@", "@", ":@"]), random.pick(HOSTS), random.pick(["", "", ":443", ":80", ":8080", ":", ":99999", ":0x1"]));
    parts.push(random.pick(["", "/", "//", "/v1/", "/a/../b", "/a b", "/é", "/%2e%2e/x", "\\x", "/a\t", " ", "/a//"]), random.pick(["", "", "", "", "?", "#", "?a=1", "#a", "?#"]));
    return parts.join("");
  };
  const verification = () => {
    const seed = signer();
    const message = random.bytes(random.below(80));
    const signature = Buffer.from(seed.signHex(message), "hex");
    let pk = Buffer.from(seed.publicKeyHex, "hex");
    const s = () => fromLittle(signature.subarray(32));
    const lowOrder = () => {
      const point = little(random.pick(SMALL_ORDER));
      if (random.chance(0.5)) point[31] |= 0x80;
      return point;
    };
    random.pick([
      () => {},
      () => (signature[random.below(64)] ^= 1 << random.below(8)),
      () => (pk[random.below(32)] ^= 1 << random.below(8)),
      () => message.length && (message[0] ^= 1),
      () => signature.set(little(s() + ORDER), 32),
      () => signature.set(little(s() + 8n * ORDER), 32),
      () => signature.set(little(ORDER), 32),
      () => signature.set(lowOrder(), 0),
      () => (pk = lowOrder()),
      () => {
        pk = lowOrder();
        signature.fill(0);
        signature.set(lowOrder(), 0);
      },
      () => (pk = little(PRIME + BigInt(random.below(19)))),
      () => signature.set(little(PRIME + BigInt(random.below(19))), 0),
    ])();
    return ["verify", pk.toString("hex"), message.toString("hex"), signature.toString("hex")];
  };
  const stream = () => {
    const isSse = random.chance(0.6);
    const end = random.pick(["\n", "\n", "\r\n", "\r"]);
    const lines = Array.from({ length: random.below(7) }, () =>
      random.pick([
        () => `${isSse ? random.pick(["data: ", "data:", "data:  "]) : ""}${toText(event())}${end}${random.pick([end, end, ""])}`,
        () => `${isSse ? "event: delta" : ""}${end}`,
        () => (isSse ? `data: {"a":${end}data: 1}${end}${end}` : "[1,\t2]\n"),
        () => random.pick([": comment\n", "id: 1\n", "data\n", " data: 1\n", "\ufeff\n", " \t\u00a0\n", "data: [DONE]\n\n", "[DONE]\n", "{\n", "\n", "\x85\n"]),
      ])(),
    );
    let bytes = Buffer.from(random.pick(["", "", "\ufeff", "\ufeff\ufeff"]) + lines.join(""));
    if (random.chance(0.2)) bytes = bytes.subarray(0, random.below(bytes.length + 1));
    if (random.chance(0.2) && bytes.length > 0) {
      bytes = Buffer.from(bytes);
      bytes.set(random.pick([[0xff], [0xc3], [0xed, 0xa0, 0x80], [0xf0, 0x9f], [0xe2, 0x82], [0xc0, 0x80], [0xf4, 0x90, 0x80, 0x80]]).slice(0, bytes.length), random.below(Math.max(1, bytes.length - 4)));
    }
    const type = isSse ? random.pick([P.SSE_CONTENT_TYPE, "text/event-stream; charset=utf-8"]) : random.pick([P.NDJSON_CONTENT_TYPE, "Text/Event-Stream", ""]);
    return ["stream", type, random.pick(["", "[DONE]"]), ...chunksOf(random, bytes)];
  };
  const spelledNumber = () => {
    const digits = () => String(random.below(10 ** (1 + random.below(9))));
    return `${random.pick(["", "-"])}${digits()}${random.pick(["", `.${digits()}`, `.${digits()}${digits()}`])}${random.pick(["", "", `e${digits().slice(0, 2)}`, `E-${digits().slice(0, 3)}`, `e+${digits().slice(0, 2)}`])}`;
  };
  const brokenJson = () => {
    const text = toText(json());
    const at = random.below(text.length);
    const extra = random.pick(["{", "}", "[", "]", ",", ":", '"', "\\", "\\u12", "\\ud800", "\t", "\x01", "0", "-", ".", "e", "nul", "tru", "\ufeff", "\u00a0", "/**/", "NaN", "'"]);
    // The Rust reads UTF-8, which cannot hold half a pair.
    return (text.slice(0, at) + extra + text.slice(at + random.below(3))).toWellFormed();
  };

  const makers = [
    () => ["parse", random.pick([() => damage(random, json()), brokenJson, spelledNumber, spelledNumber])()],
    () => ["canonical", random.pick([() => damage(random, json()), spelledNumber])()],
    () => ["to_header", damage(random, json())],
    () => {
      const seed = random.hex(32);
      const own = P.Ed25519Signer.fromSeedHex(seed);
      const seller = { seller_address: own.stellarAddress, seller_ed25519_pk: own.publicKeyHex };
      const channel = { channel_id: random.hex(32), request_id: requestId(), request_hash: random.hex(32) };
      const [kind, signed] = random.pick([
        () => {
          const offers = { offerings: [offering()], issued_at_unix: NOW, ttl_sec: 300 };
          const at = { endpoint_mode: "tunnel", tunnel_id: P.tunnelIdFor(own.publicKeyHex), endpoint_url: null };
          return ["manifest", P.signManifest(own, { manifest_version: 2, ...seller, settlement_chains: [], ...at, ...offers })];
        },
        () => ["receipt", receipt(own)],
        () => ["auth", P.signRequestAuth(own, { op: "infer", ...channel, pricing_hash: random.hex(32), issued_at_unix: NOW })],
        () => ["hello", P.signHello(own, { type: "hello", seller_ed25519_pk: own.publicKeyHex, nonce: random.hex(32), audience: "é\ud800", issued_at_unix: NOW })],
      ])();
      return ["resign", kind, seed, toText(signed)];
    },
    () => ["header", random.pick([() => P.encodeHeaderJson(json()), () => changeText(random, P.encodeHeaderJson({ a: json() }) || "x")])()],
    () => ["string", damage(random, { a: "é".repeat(random.below(8)) }).slice(5, -1) || '""', "5"],
    () => ["string", toText(random.pick([random.text(), "😀".repeat(3)])), "5"],
    () => ["hex", toText(random.pick([random.hex(32), changeText(random, random.hex(32)), null, 5]))],
    () => ["decimal", toText(random.pick([String(random.below(9_999)), changeText(random, "9007199254740993"), "0", "00", "-0", ""])), random.pick(["4294967295", String(2n ** 64n - 1n), String(2n ** 127n - 1n)])],
    () => ["integer", spelledNumber(), random.pick(["0", "1"]), random.pick(["100", String(2 ** 53 - 1)])],
    () => ["finite", random.pick([spelledNumber(), "0.5", "1e-9", "-0", "2", "2.0000000000000001"]), "2"],
    () => ["base_url", url(), String(random.chance(0.5))],
    () => ["classify", random.pick(HOSTS)],
    () => ["address", toText(random.pick([address(), changeText(random, address()), address().toLowerCase(), StrKey.encodePreAuthTx(random.bytes(32)), StrKey.encodeEd25519SecretSeed(random.bytes(32)), null]))],
    () => ["secret", random.pick([(s) => s, (s) => ` ${s}\n\ufeff`, (s) => `${s}\x85`, (s) => changeText(random, s), (s) => s.toLowerCase()])(StrKey.encodeEd25519SecretSeed(random.bytes(32)))],
    () => ["sign", random.hex(32), random.hex(random.below(100))],
    verification,
    verification,
    () => ["channel_id", random.hex(32), address(), random.hex(16)],
    wireAuth,
    wireAuth,
    () => ["pricing", damage(random, pricing())],
    () => ["usage", damage(random, usage())],
    () => ["cost", toText(usage()), toText(pricing()), String(random.integer(3_000_000_000)), String(random.integer(2_000_000_000)), String(random.integer(2 ** 53)), String(random.integer(2 ** 24)), String(random.integer(10_000_000))],
    () => ["cost", toText(usage()), toText(pricing()), "3000000000", "2000000000", String(random.below(10 ** random.below(16))), "9", "1"],
    () => ["manifest", manifest(), String(NOW), String(random.chance(0.5))],
    () => ["manifest", manifest(), String(NOW), String(random.chance(0.5))],
    () => ["offering", damage(random, offering())],
    () => {
      const signed = Array.from({ length: random.below(4) }, manifest).map((text) => {
        const parsed = JSON.parse(text);
        const given = { seller_id: parsed?.seller_ed25519_pk, offering: parsed?.offerings?.[0], quality_score: random.pick([null, 0.5, 1, 1.1]), ttft_ms: 120.25, tokens_per_sec: null, last_probe_at_unix: NOW, manifest: parsed };
        return random.chance(0.5) ? given : JSON.parse(damage(random, given));
      });
      return ["offerings", random.chance(0.9) ? toText({ offerings: signed }) : damage(random, { offerings: signed }), String(NOW), "true"];
    },
    () => ["filter", random.pick(["", "a b&c=d/é+*~'()", random.text().toWellFormed()]), random.pick(["", "tee_e2ee"]), random.pick(["", "5", "9007199254740991"]), random.pick(["", "0.5", "1e-7", "0.1", "1"]), random.pick(["", "price", "latency"]), random.pick(["", "20"])],
    () => ["directory_refusal", String(random.pick([400, 404, 500, 503])), random.pick(["", "nope", "null", "5", "[]", '{"error":null}', '{"error":{}}', '{"error":{"code":"unknown_seller","message":"é"}}', '{"error":{"code":null,"message":"m"}}'])],
    () => ["request", damage(random, request())],
    () => ["request", damage(random, request())],
    () => ["event", damage(random, event())],
    () => ["event", damage(random, event())],
    () => ["hash", random.chance(0.5) ? random.hex(32) : "", ...Array.from({ length: random.below(5) }, () => toText(delta()))],
    () => {
      const buyer = signer();
      const op = random.pick(["infer", "close"]);
      const auth = P.signRequestAuth(buyer, {
        op,
        channel_id: random.hex(32),
        request_id: requestId(),
        request_hash: random.hex(32),
        ...(op === "infer" ? { pricing_hash: random.hex(32) } : {}),
        ...(random.chance(0.5) ? { e2ee_hash: random.hex(32) } : {}),
        issued_at_unix: NOW,
      });
      return ["auth", damage(random, auth), buyer.publicKeyHex];
    },
    () => ["receipt", damage(random, receipt(signer()))],
    () => ["receipt", damage(random, receipt(signer()))],
    () => ["e2ee_header", P.encodeHeaderJson(JSON.parse(damage(random, { v: 1, buyer_x25519_pk: random.hex(32), seller_x25519_pk: random.hex(32) })) ?? null)],
    () => {
      const low = little(random.pick(LOW_U));
      if (random.chance(0.5)) low[31] |= 0x80;
      return ["x25519", random.hex(32), random.pick([random.hex(32), low.toString("hex"), little(PRIME + 9n).toString("hex")])];
    },
    () => ["derive", random.hex(32), random.hex(32), random.hex(32), random.hex(32), requestId()],
    () => ["encrypt_request", ...turn(), random.text().toWellFormed()],
    () => {
      const args = turn();
      const body = JSON.parse(P.encryptInferRequest(turnOf(args).reqKey, turnOf(args).context, toText(json())));
      return ["decrypt_request", ...otherTurn(args), random.chance(0.5) ? toText(body) : damage(random, random.pick([body, { v: 1, ct: random.pick(CIPHERTEXTS) }]))];
    },
    () => ["encrypt_events", ...turn(), ...Array.from({ length: random.below(4) }, () => toText(event()))],
    () => {
      const args = turn();
      const encryptor = new P.E2eeResponseEncryptor(turnOf(args).resKey, turnOf(args).context);
      const events = Array.from({ length: 1 + random.below(4) }, () => encryptor.encrypt(event()));
      if (random.chance(0.3)) events.splice(random.below(events.length), 1);
      if (random.chance(0.2)) events.push(...events.slice(-1));
      return ["decrypt_events", ...otherTurn(args), ...events.map((e) => (random.chance(0.7) ? toText(e) : damage(random, e)))];
    },
    () => ["encrypt_error", ...turn(), random.pick(["overloaded", "é", "\ud800"]).toWellFormed(), random.hex(12), toText({ message: random.text(), a: json() }), random.pick(["1", "64", "1024"])],
    () => {
      const args = turn();
      const sealed = P.encryptErrorDetails(turnOf(args).errKey, turnOf(args).context, "overloaded", { a: json() }, random.bytes(12), 64);
      return ["decrypt_error", ...otherTurn(args), random.pick(["overloaded", "overloaded", "other"]), random.chance(0.5) ? toText(sealed) : damage(random, sealed)];
    },
    () => {
      const args = random.chance(0.6) ? turn() : null;
      const body = random.pick([() => refusalBody(args), () => refusalBody(null), () => Buffer.from(random.pick(["", "null", "5", "[]", "{}", '{"error":[]}', "<html>", '\ufeff{"error":{"code":"a"}}'])), () => random.bytes(9)])();
      return ["refusal", String(random.pick([201, 400, 402, 429, 500, 503])), body.toString("hex"), ...(args ? otherTurn(args) : [""])];
    },
    stream,
    stream,
    () => ["format", toText(event()), random.pick([P.SSE_CONTENT_TYPE, P.NDJSON_CONTENT_TYPE])],
    () => ["node_frame", damage(random, frame())],
    () => ["directory_frame", damage(random, frame())],
  ];
  for (const host of HOSTS) yield ["classify", host];
  for (const u of LOW_U) yield ["x25519", random.hex(32), little(u).toString("hex")];
  yield ["refusal", "500", Buffer.from(`{"error":{"code":"${"a".repeat(2 ** 20)}"}}`).toString("hex"), ""];
  yield ["refusal", "500", Buffer.from(`{"error":{"code":"${"é".repeat(2 ** 20 - 21)}"}}`).toString("hex"), ""];
  yield ["offerings", toText({ offerings: Array(10_001).fill(raw("1")) }), String(NOW), "false"];
  for (let i = 0; i < count; i++) yield makers[i % makers.length]();
}
