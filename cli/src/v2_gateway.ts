/** A buyer-operated gateway uses its own Testnet identity. Its operator runs these commands on
 * the host. Neither an agent HTTP credential nor a member token ever loads a wallet. */
import { Keypair } from "@stellar/stellar-sdk";
import * as fs from "node:fs";
import * as path from "node:path";
import { isMarketNetwork } from "./shared/config.js";
import { ensureDirStrict, resolveStateRootDir } from "./shared/state.js";
import { clientKeyPath, readKeyFile } from "./v2_account.js";
import { channelStoreKey } from "./v2_channel.js";
import { type Flags, buildClient, checkFlags, text } from "./v2_cli.js";
import { effectiveWallet } from "./v2_diagnose.js";
import { MarketError, MarketStore, readPrivateFile, writePrivateFile } from "./v2_market_store.js";

const stamp = () => path.join(resolveStateRootDir(), "gateway-v1.json");
const wrong = () => new MarketError("gateway_identity",
  "Use the gateway's own --state-dir and Testnet wallet. No personal wallet can be imported.");

export function requirePersonalState(): void {
  if (fs.existsSync(stamp())) throw wrong();
}

/** Called before commands parse a wallet. Use the default Testnet contracts for this pilot. */
export function selectGateway(flags: Flags, initialize: boolean) {
  const dir = text(flags, "state-dir");
  if (!dir || flags.has("wallet") || process.env.STARCAST_WALLET_SECRET ||
      flags.has("chain") || ["channels-contract", "deposits-contract", "token-contract"].some((flag) => flags.has(flag)) ||
      process.env.STARCAST_V2_CHANNELS_CONTRACT_ID || process.env.STARCAST_V2_DEPOSITS_CONTRACT_ID ||
      !isMarketNetwork(buildClient(flags).config)) throw wrong();
  const root = path.resolve(dir);
  if (initialize) {
    checkFlags(flags, ["state-dir", "json", "no-color"], "gateway init");
    if (root === path.resolve(resolveStateRootDir()) || fs.existsSync(root)) {
      throw new MarketError("existing_directory", "Choose a new, separate gateway state directory.");
    }
    fs.mkdirSync(root, { mode: 0o700 });
  }
  process.env.STARCAST_STATE_DIR = root;
  if (!fs.existsSync(root) || !initialize && !fs.existsSync(stamp())) throw wrong();
  ensureDirStrict(root, "gateway");
  if (initialize) {
    const pair = Keypair.random();
    writePrivateFile(clientKeyPath(), pair.secret());
    writePrivateFile(stamp(), JSON.stringify({ schema: "starcast-gateway-v1", buyer: pair.publicKey() }));
  }
  try {
    const marker = JSON.parse(readPrivateFile(stamp()));
    const secret = readKeyFile(clientKeyPath());
    if (!secret || marker.schema !== "starcast-gateway-v1" || marker.buyer !== Keypair.fromSecret(secret).publicKey()) throw wrong();
    const buyer = effectiveWallet(flags);
    if (buyer.address !== marker.buyer) throw wrong();
    if (initialize) new MarketStore({ gateway: true, initializeFor: channelStoreKey(buyer) }).close();
    return buyer;
  } catch { throw wrong(); }
}

export async function checkGatewayFunding(wallet: ReturnType<typeof selectGateway>): Promise<void> {
  const [account, approved] = await Promise.all([wallet.getBuyerAccount(), wallet.isModuleApproved()]);
  if (!approved || !account || account.buyerPkHex !== wallet.signerPkHex ||
      account.availableStroops + account.lockedStroops === 0n) {
    throw new MarketError("gateway_unfunded", "Review gateway vault status, deposit and approval before starting.");
  }
}
