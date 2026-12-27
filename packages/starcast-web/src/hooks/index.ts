/**
 * Everything the UI needs. A page is wired like this:
 *
 *     const directory = useDirectory();
 *     const wallet = useWallet();
 *     const vault = useVault(wallet);
 *     const relay = useFreeRelay(wallet);
 *     const chat = useV2Chat({ wallet, vault, relay, offerings: directory.offerings });
 *     const points = usePoints();
 *
 * No action rejects. Those that can fail resolve to `false` or `null`, and the hook's `error` says why.
 */

export { type DirectoryHook, type SellerView, useDirectory } from "./useDirectory.js";
export { type FreeRelayHook, useFreeRelay } from "./useFreeRelay.js";
export { type PointsHook, usePoints } from "./usePoints.js";
export { type SearchChoice, type SendBlock, type V2ChatHook, type V2ChatOptions, useV2Chat } from "./useV2Chat.js";
export { type VaultHook, useVault } from "./useVault.js";
export { type WalletHook, useWallet } from "./useWallet.js";

export type { Attachment, Tray } from "../lib/attachments.js";
export type { ChatError, ChatMessage, ChatThread, MessageStatus, RelayNote, TurnReceipt } from "../lib/chat.js";
export type { DirectoryHealth, DirectoryOffering, OfferingTelemetry, RejectedManifest } from "../lib/directory.js";
export type { FreeAllowance, FreeQuota, RelayModel } from "../lib/free_relay.js";
export type { AccountPoints, Leaderboard, LeaderboardEntry, PointsEpoch, PointsHealth, PointsRole } from "../lib/points.js";
export type { ReasoningEffort } from "../lib/protocol.js";
export type { SettleResult } from "../lib/session.js";
export type { ReclaimResult, VaultStatus } from "../lib/soroban.js";
export type { VaultAction } from "../lib/vault_controller.js";
export type { DemoProvisionStep } from "../lib/wallet.js";
export type { WalletMode } from "../lib/wallet_controller.js";
