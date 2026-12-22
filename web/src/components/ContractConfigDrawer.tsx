import { useState } from "react";
import {
  DEFAULT_CONTRACT_CONFIG as defaults,
  isExternalProviderMode,
  isValidContractId,
  isValidAssetCode,
  isValidEndpointUrl,
  isValidPublicKey,
  stellarLabContractUrl,
  type UrlConfigOverrides,
} from "../config/contracts";
import { providerRate } from "../lib/mpp";
import type { ContractConfig, MppProbeState, OpmlProbeState } from "../types/soroban";
import { DismissButton, Notice, Sheet } from "./Controls";
import { Icon } from "./Icon";

interface Props {
  config: ContractConfig;
  urlOverrides?: UrlConfigOverrides;
  onClose: () => void;
  onSave: (next: ContractConfig) => void;
  onReprobe: () => void;
  mpp: MppProbeState;
  opml: OpmlProbeState;
  locked: boolean;
  busy: boolean;
}

type Field = Exclude<
  keyof ContractConfig,
  | "networkPassphrase"
  | "friendbotUrl"
  | "deepseekWeightsRoot"
  | "modelEndpoints"
  | "selectedRelayModel"
  | "providerMode"
>;
export function ContractConfigDrawer({
  config,
  urlOverrides,
  onClose,
  onSave,
  onReprobe,
  mpp,
  opml,
  locked,
  busy,
}: Props) {
  const [draft, setDraft] = useState(config);
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState(false);
  const [preview, setPreview] = useState(false);
  const dirty = (Object.keys({ ...config, ...draft }) as (keyof ContractConfig)[]).some((k) => {
    if (k === "modelEndpoints") {
      return (
        JSON.stringify(draft.modelEndpoints ?? {}) !== JSON.stringify(config.modelEndpoints ?? {})
      );
    }
    return config[k] !== draft[k];
  });
  const loading = mpp.infoLoading || mpp.channelLoading || opml.judgeLoading;
  const available = providerRate(mpp.mppInfo) > 0n;
  const connected = available && mpp.factoryConfig && opml.judgeConfig;
  const probes = [
    {
      name: "Provider",
      about: "Runs the model",
      loading: mpp.infoLoading,
      ok: available,
      state: !available ? "Unavailable" : mpp.mppInfo?.mock_mode ? "Test fixture" : "Ready",
    },
    {
      name: "Payment channel",
      about: "Holds deposits",
      loading: mpp.channelLoading,
      ok: !!mpp.factoryConfig,
      state: mpp.factoryConfig ? "Connected" : "Unavailable",
    },
    {
      name: "Model registry",
      about: "Settles disputes",
      loading: opml.judgeLoading,
      ok: !!opml.judgeConfig,
      state: opml.judgeConfig ? "Connected" : "Unavailable",
    },
  ];
  const working = probes.filter((probe) => probe.ok).length;
  function field(key: Field, title: string, kind: "text" | "url" | "number" | "contract" = "text") {
    const id = "cfg-" + key;
    return (
      <div className="sc-field">
        <div className="sc-split">
          <label htmlFor={id}>{title}</label>
          {kind === "contract" && draft[key] && (
            <a
              className="sc-link"
              href={stellarLabContractUrl(String(draft[key]))}
              target="_blank"
              rel="noreferrer"
            >
              Stellar Lab
              <Icon name="launch" size={12} />
            </a>
          )}
        </div>
        <input
          id={id}
          type={kind === "contract" ? "text" : kind}
          spellCheck={false}
          min={kind === "number" ? 1 : undefined}
          placeholder={String(defaults[key] ?? "Not set")}
          value={draft[key] ?? ""}
          onChange={(e) => {
            setDraft({ ...draft, [key]: e.target.value });
            setProblem("");
            setSaved(false);
            setPreview(false);
          }}
        />
      </div>
    );
  }
  function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const next = { ...draft };
    for (const key of Object.keys(next) as (keyof ContractConfig)[]) {
      if (key === "modelEndpoints" || key === "selectedRelayModel" || key === "providerMode") {
        continue;
      }
      const value = String(next[key] ?? "").trim();
      if (key === "mppVaultId" || key === "vaultCoordinatorUrl") {
        next[key] = value.replace(/\/+$/, ""); // empty turns the vault off
        continue;
      }
      if (
        key === "opmlModelSlot" ||
        key === "bitguardCartridgeId" ||
        key === "tinystoryCartridgeId"
      )
        next[key] = Number(value) || defaults[key];
      else next[key] = value || defaults[key];
    }
    next.opmlWorkerUrl = next.opmlWorkerUrl.replace(/\/+$/, "");
    if ([next.opmlWorkerUrl, next.rpcUrl].some((value) => !isValidEndpointUrl(value))) {
      setProblem("Enter an HTTPS URL (or http://localhost for local testing).");
      return;
    }
    if (!isValidPublicKey(next.providerAddress)) {
      setProblem("Invalid Stellar provider address. Expected a valid G... Ed25519 public key.");
      return;
    }
    const contractKeys = [
      "mppChannelId",
      "opmlJudgeId",
      "tokenContractId",
      "engineId",
      "vaultId",
      "aiArbiterId",
    ] as const;
    for (const key of contractKeys) {
      if (!isValidContractId(next[key])) {
        setProblem(`Invalid Stellar contract ID for ${key}. Expected a valid C... StrKey.`);
        return;
      }
    }
    if (!isValidAssetCode(next.assetCode) || !isValidPublicKey(next.assetIssuer)) {
      setProblem("Enter the payment asset code (1 to 12 letters or digits) and its G... issuer.");
      return;
    }
    if (next.mppVaultId && !isValidContractId(next.mppVaultId)) {
      setProblem("Invalid vault contract ID. Expected a valid C... StrKey.");
      return;
    }
    if (next.vaultCoordinatorUrl && !isValidEndpointUrl(next.vaultCoordinatorUrl)) {
      setProblem("Enter an HTTPS URL for the vault Coordinator (or http://localhost).");
      return;
    }
    if (!next.mppVaultId !== !next.vaultCoordinatorUrl) {
      setProblem("The vault needs both a contract and a Coordinator. Fill in both or clear both.");
      return;
    }
    setProblem("");
    setPreview(false);
    setDraft(next);
    setSaved(true);
    onSave(next);
    e.currentTarget.closest(".sc-sheet-body")?.scrollTo({ top: 0, behavior: "instant" });
  }
  return (
    <Sheet title="Provider and contracts" icon="network" className="sc-config" onClose={onClose}>
      <form onSubmit={save} className="sc-connections">
        {urlOverrides && urlOverrides.keys.length > 0 && (
          <Notice warning={urlOverrides.hasUntrustedOverride}>
            URL query parameters are overriding{" "}
            {urlOverrides.keys.join(", ")} for this page session. They are not saved to
            browser storage unless you explicitly save below.
          </Notice>
        )}
        {locked && (
          <Notice>
            Changes apply to new channels. Open channels keep their original provider and contracts.
          </Notice>
        )}
        <section className="sc-probes" aria-busy={loading}>
          <h3>
            {loading
              ? "Checking connections…"
              : connected
                ? "Everything is connected"
                : working
                  ? `${working} of ${probes.length} connected`
                  : "Nothing is connected"}
          </h3>
          <ul>
            {probes.map((probe) => (
              <li key={probe.name}>
                <i
                  className={
                    probe.loading ? "sc-led is-off" : probe.ok ? "sc-led" : "sc-led is-warning"
                  }
                />
                <span>
                  {probe.name}
                  <small>{probe.about}</small>
                </span>
                <span className={probe.ok || probe.loading ? "sc-probe-state" : "sc-probe-state sc-gold"}>
                  {probe.loading ? "Checking…" : probe.state}
                </span>
              </li>
            ))}
          </ul>
          <button
            className="sc-text-action sc-mint"
            type="button"
            disabled={loading}
            onClick={onReprobe}
          >
            <Icon name="refresh" size={15} className={loading ? "sc-spin" : ""} />
            Check saved connections
          </button>
          {saved && (
            <p
              role="status"
              className={loading || connected ? "sc-small sc-mint" : "sc-small sc-gold"}
            >
              {loading
                ? "Saved. Checking connections…"
                : connected
                  ? "Saved. All three connections are ready."
                  : "Saved. Some connections are unavailable."}
            </p>
          )}
        </section>
        <section className="sc-config-group">
          {field("opmlWorkerUrl", "Provider for new chats", "url")}
          {mpp.infoError && (
            <Notice warning>
              Couldn’t reach the current provider. Enter the gateway base URL without{" "}
              <code>/api/mpp</code>.
            </Notice>
          )}
        </section>
        <details className="sc-disclosure" open={!!problem}>
          <summary>
            Contracts and network
            <Icon name="down" size={15} />
          </summary>
          <section className="sc-config-group">
            <h4>Vault</h4>
            <p className="sc-small">
              With both set, one vault pays every compatible provider. Leave both empty to use a
              separate deposit for each chat.
            </p>
            {field("mppVaultId", "Vault contract", "contract")}
            {field("vaultCoordinatorUrl", "Vault service", "url")}
          </section>
          <section className="sc-config-group">
            <h4>Payments and disputes</h4>
            {field("mppChannelId", "Payment channel contract", "contract")}
            {field("opmlJudgeId", "Dispute judge contract", "contract")}
            {field("tokenContractId", "Payment token contract (USDC)", "contract")}
            {field("assetCode", "Payment asset code")}
            {field("assetIssuer", "Payment asset issuer")}
          </section>
          <section className="sc-config-group">
            <h4>Provider payout</h4>
            <div className="sc-field">
              <span>Provider payout mode</span>
              <div className="sc-choices">
                <button
                  type="button"
                  aria-pressed={!isExternalProviderMode(draft)}
                  onClick={() => {
                    setDraft({ ...draft, providerMode: "demo" });
                    setSaved(false);
                  }}
                >
                  Demo Testnet signer
                </button>
                <button
                  type="button"
                  aria-pressed={isExternalProviderMode(draft)}
                  onClick={() => {
                    setDraft({ ...draft, providerMode: "external" });
                    setSaved(false);
                  }}
                >
                  External provider
                </button>
              </div>
              <p className="sc-small">
                {isExternalProviderMode(draft)
                  ? "External mode verifies the gateway’s advertised provider_address against the Stellar G... address below and routes funds directly to that provider."
                  : "Demo Testnet mode uses a browser-funded ephemeral provider keypair so you can run full open/dispute/settle flows in 1 click without a hot wallet."}
              </p>
            </div>
            {field("providerAddress", "External provider address (G…)", "text")}
          </section>
          <section className="sc-config-group">
            <h4>Model</h4>
            {field("opmlModelSlot", "Model slot", "number")}
            <p className="sc-small">
              A slot is a model’s number in the on-chain registry. To switch models or give one its
              own provider, use the model picker.
            </p>
          </section>
          <section className="sc-config-group">
            <h4>Network</h4>
            {field("rpcUrl", "Stellar Testnet RPC", "url")}
            <div className="sc-field">
              <span>Network passphrase</span>
              <code>{draft.networkPassphrase}</code>
            </div>
          </section>
        </details>
        <details className="sc-disclosure">
          <summary>
            Archived R&amp;D contracts
            <Icon name="down" size={15} />
          </summary>
          <section className="sc-config-group">
            {field("engineId", "Inference engine", "contract")}
            {field("vaultId", "Guarded vault", "contract")}
            {field("aiArbiterId", "AI arbiter", "contract")}
            {field("bitguardCartridgeId", "BitGuard cartridge", "number")}
            {field("tinystoryCartridgeId", "TinyStory cartridge", "number")}
          </section>
        </details>
        {problem && (
          <div className="sc-error" role="alert">
            {problem}
          </div>
        )}
        <button
          type="button"
          className="sc-text-action sc-mint"
          disabled={busy}
          onClick={() => {
            setDraft({ ...defaults });
            setProblem("");
            setPreview(true);
            setSaved(false);
          }}
        >
          Preview defaults <Icon name="send" size={14} />
        </button>
        {preview && (
          <p className="sc-small" role="status">
            Default values are in the form. Save to apply them.
          </p>
        )}
        <div className="sc-actions">
          <DismissButton className="sc-text-action">
            {saved && !dirty ? "Done" : "Cancel"}
          </DismissButton>
          <button
            className="sc-primary"
            disabled={busy || (saved && !dirty && loading)}
            type="submit"
          >
            Save and check
            <Icon name="check" size={15} />
          </button>
        </div>
      </form>
    </Sheet>
  );
}
