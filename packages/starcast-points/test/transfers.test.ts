import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type HorizonOptions,
  HorizonTransferGraphSource,
  MemoryTransferGraphSource,
  type TransferGraphSource,
  collectTransferGraph,
  parseAmount,
} from "../src/index.js";
import {
  AUDIT_OPTIONS,
  DEPOSITS,
  EPOCH,
  NOON,
  type Reply,
  channel,
  contract,
  hash,
  serve,
  transfer,
  wallet,
} from "./helpers.js";

const [ALICE, BOB] = [wallet("alice"), wallet("bob")];
const ISSUER = wallet("circle");
const USDC = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER };

let nextToken = 1;
const payment = (fields: object, unix = NOON) => ({
  paging_token: String(nextToken++),
  transaction_successful: true,
  type: "payment",
  created_at: new Date(unix * 1_000).toISOString(),
  transaction_hash: hash("payment"),
  ...fields,
});
const page = (records: object[]): Reply => ({ body: { _embedded: { records } } });

const source = (horizonUrl: string, extra: Partial<HorizonOptions> = {}) =>
  new HorizonTransferGraphSource({ horizonUrl, usdc: { code: "USDC", issuer: ISSUER }, retryDelayMs: 1, ...extra });
const read = (from: TransferGraphSource, ...addresses: string[]) =>
  from.getRecentUsdcTransfers(addresses, EPOCH.startUnix, EPOCH.endUnix);

test("finds USDC in every kind of payment, and nothing else", async (t) => {
  const sent = { from: ALICE, to: BOB };
  const xlm = { asset_type: "native" };
  const url = await serve(t, () =>
    page([
      payment({ ...sent, ...USDC, amount: "1.0000000" }),
      payment({ ...sent, ...USDC, type: "path_payment_strict_send", amount: "2.0000000", source_amount: "9.0000000" }),
      payment({
        ...sent,
        ...xlm,
        type: "path_payment_strict_receive",
        amount: "50.0000000",
        source_amount: "3.0000000",
        source_asset_code: "USDC",
        source_asset_issuer: ISSUER,
      }),
      payment({
        type: "invoke_host_function",
        asset_balance_changes: [
          { ...USDC, type: "transfer", ...sent, amount: "0.0100000" },
          { ...USDC, type: "transfer", from: DEPOSITS, to: ALICE, amount: "4.0000000" },
          { ...USDC, type: "mint", to: ALICE, amount: "7.0000000" },
          { ...xlm, type: "transfer", ...sent, amount: "7.0000000" },
        ],
      }),
      payment({ type: "invoke_host_function", asset_balance_changes: null }),
      payment({ type: "create_account", funder: ALICE, account: BOB, starting_balance: "5.0000000" }),
      payment({ ...sent, ...xlm, amount: "7.0000000" }),
      payment({ ...sent, ...USDC, asset_issuer: wallet("counterfeiter"), amount: "7.0000000" }),
      payment({ ...sent, ...USDC, amount: "7.0000000", transaction_successful: false }),
    ]),
  );
  const { transfers, unreadable } = await read(source(url), ALICE);
  assert.deepEqual(unreadable, []);
  assert.deepEqual(
    transfers.map(({ from, to, amountStroops }) => [from, to, amountStroops]),
    [
      [ALICE, BOB, 10_000_000n],
      [ALICE, BOB, 20_000_000n],
      [ALICE, BOB, 30_000_000n],
      [ALICE, BOB, 100_000n],
      [DEPOSITS, ALICE, 40_000_000n],
    ],
  );
});

test("pages back in time to the start of the epoch and no further", async (t) => {
  const pages = [
    Array.from({ length: 200 }, () => payment({ from: ALICE, to: BOB, ...USDC, amount: "1.0000000" }, EPOCH.endUnix + 1)),
    Array.from({ length: 200 }, () => payment({ from: ALICE, to: BOB, ...USDC, amount: "1.0000000" })),
    [EPOCH.startUnix, EPOCH.startUnix - 1].map((unix) => payment({ from: BOB, to: ALICE, ...USDC, amount: "1.0000000" }, unix)),
  ];
  const requests: { url: string; userAgent: string | undefined }[] = [];
  const url = await serve(t, (request) => {
    requests.push({ url: request.url!, userAgent: request.headers["user-agent"] });
    return page(pages[requests.length - 1]!);
  });
  const { transfers } = await read(source(url), ALICE);
  assert.equal(transfers.length, 201);
  const path = `/accounts/${ALICE}/payments?order=desc&limit=200`;
  assert.deepEqual(
    requests.map((request) => request.url),
    [path, `${path}&cursor=${pages[0]!.at(-1)!.paging_token}`, `${path}&cursor=${pages[1]!.at(-1)!.paging_token}`],
  );
  assert.equal(requests[0]!.userAgent, "starcast-points/1.0");
});

test("a history that is too long fails the audit, as a cut would hide links", async (t) => {
  let requests = 0;
  const url = await serve(t, () => {
    requests += 1;
    return page(Array.from({ length: 200 }, () => payment({ from: ALICE, to: BOB, ...USDC, amount: "0.0000001" })));
  });
  await assert.rejects(read(source(url, { maxPagesPerAccount: 3 }), ALICE), /more than 600 payments/);
  assert.equal(requests, 3);
});

test("tries again when Horizon is busy, and gives up in the end", async (t) => {
  let requests = 0;
  const replies = (statuses: number[]) =>
    serve(t, () => {
      const status = statuses[requests++] ?? 200;
      return status === 200 ? page([]) : { status, headers: { "retry-after": "0" } };
    });
  await read(source(await replies([429, 503])), ALICE);
  assert.equal(requests, 3);

  requests = 0;
  await assert.rejects(read(source(await replies([500, 500, 500]), { attempts: 3 }), ALICE), /HTTP 500/);
  assert.equal(requests, 3);

  requests = 0;
  await assert.rejects(read(source(await replies([400])), ALICE), /HTTP 400/);
  assert.equal(requests, 1);
});

test("one account that fails stops the rest", async (t) => {
  let requests = 0;
  const url = await serve(t, () => (++requests === 1 ? { status: 400 } : page([])));
  const many = Array.from({ length: 50 }, (_, i) => wallet(`account ${i}`));
  await assert.rejects(read(source(url, { concurrency: 2 }), ...many), /HTTP 400/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(requests < 10, `${requests} requests`);
});

test("a Horizon that hangs is given up on", async (t) => {
  const url = await serve(t, () => null);
  await assert.rejects(read(source(url, { timeoutMs: 30, attempts: 2 }), ALICE), /timeout/i);
});

test("does not follow redirects", async (t) => {
  const url = await serve(t, () => ({ status: 302, headers: { location: "http://127.0.0.1:1/" } }));
  await assert.rejects(read(source(url, { attempts: 1 }), ALICE));
});

test("unknown accounts have no payments, and contract wallets cannot be asked about", async (t) => {
  const requests: string[] = [];
  const url = await serve(t, (request) => {
    requests.push(request.url!);
    return { status: 404 };
  });
  const smartWallet = contract("smart wallet");
  assert.deepEqual(await read(source(url), ALICE, smartWallet), { transfers: [], unreadable: [smartWallet] });
  assert.equal(requests.length, 1);
});

test("amounts are read digit by digit", () => {
  assert.equal(parseAmount("0.0000001"), 1n);
  assert.equal(parseAmount("0.0100000"), 100_000n);
  assert.equal(parseAmount("922337203685.4775807"), 9_223_372_036_854_775_807n);
  assert.equal(parseAmount("12"), 120_000_000n);
  for (const bad of ["", "-1.0", "1e3", "1.00000001", ".5", "NaN"]) assert.throws(() => parseAmount(bad), bad);
});

test("asks about both sides and the wallets next to them, but never about exchanges", async () => {
  const [seller, exchange, near, far, payee, other] = ["s", "exchange", "near", "far", "payee", "other"].map(wallet);
  const memory = new MemoryTransferGraphSource([
    transfer(near!, ALICE),
    transfer(far!, near!),
    transfer(seller!, payee!),
    transfer(exchange!, seller!),
    transfer(exchange!, other!),
    transfer(ALICE, other!),
    transfer(DEPOSITS, seller!),
  ]);
  const asked: string[][] = [];
  const spy: TransferGraphSource = {
    getRecentUsdcTransfers: (addresses, start, end) => {
      asked.push([...addresses]);
      return memory.getRecentUsdcTransfers(addresses, start, end);
    },
  };
  const options = { ...AUDIT_OPTIONS, exchangeAllowlist: new Set([exchange!]) };
  const { transfers } = await collectTransferGraph(spy, EPOCH, [channel(ALICE, seller!)], options);
  assert.deepEqual(asked, [[ALICE, seller!].sort(), [near!, payee!].sort()]);
  assert.ok(transfers.some((found) => found.from === far && found.to === near));
});
