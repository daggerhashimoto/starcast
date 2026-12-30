import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { channelStoreKey } from "../v2_channel.js";
import { BudgetJournal } from "../v2_journal.js";
import { type ClientName, type Selection, readSelection, sellerTerms } from "../v2_market.js";
import { MarketStore, randomHex } from "../v2_market_store.js";
import { type SellerCandidate } from "../v2_protocol.js";
import { startV2Proxy } from "../v2_proxy.js";
import { DirectoryDiscoveryAdapter } from "../v2_router.js";
import { localOperator } from "../v2_workspace.js";
import { Market, type SellerOptions } from "./market.js";

export function syntheticSelection(candidates: SellerCandidate[], overrides: Partial<Selection> = {}): Selection {
  return readSelection({
    schema: "starcast-selection-v1", network: "stellar-testnet", policy_version: 1,
    selection_id: randomHex(), service_id: candidates[0].offering.service_id, protocol: "openai-chat",
    required: { tools: false, reasoning: false, encrypted: true, verified_tee: false },
    workload: { total_input: 1000, cached_included: 0, cache_write: 0, output: 32 },
    max_output_tokens: 128, max_input_nusd_per_token: 5000, max_output_nusd_per_token: 5000,
    max_turn_stroops: "50000", daily_budget_stroops: "100000", expires_at_unix: Math.floor(Date.now() / 1000) + 86400,
    sellers: candidates.map(sellerTerms), ...overrides,
  });
}

export function tempRoot(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-strict-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}

export const SAMPLE = { model: "qwen3-32b", max_tokens: 100, messages: [{ role: "user", content: "Hello" }] };

export async function strictMarket(
  t: TestContext, sellers: SellerOptions[] = [{}], overrides: Partial<Selection> = {}, client: ClientName = "curl",
) {
  const root = tempRoot(t);
  const market = await Market.open(undefined, sellers.map((s) => ({ e2ee: true, ...s })));
  t.after(() => market.close());
  const candidates = await new DirectoryDiscoveryAdapter(market.directory.url, { allowLocalEndpoints: true }).query({});
  const profile = syntheticSelection(candidates, overrides);
  const db = new MarketStore({ root, initializeFor: channelStoreKey(market.buyer) });
  t.after(() => db.close());
  const journal = new BudgetJournal(db, profile);
  const owner = localOperator();
  const issued = journal.workspace.issue(owner, { profile, client });
  const principal = journal.workspace.authenticate(issued.secret);
  const channels = market.buyerChannels({ onChecked: (receipt) => journal.checked(receipt), proactiveTopUp: false });
  const router = market.router({ journal, requireE2ee: true, channels });
  const proxy = await startV2Proxy({ router, port: 0 });
  t.after(() => proxy.shutdown());
  const post = (body: unknown = SAMPLE, headers = {}, endpoint = "/v1/chat/completions") => fetch(proxy.baseUrl + endpoint, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + issued.secret, ...headers },
    body: JSON.stringify(body),
  });
  return {
    root, market, candidates, profile, db, journal, owner, issued, principal, router, proxy, post,
    activity: () => journal.activity(owner),
  };
}
