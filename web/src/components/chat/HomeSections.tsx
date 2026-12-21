import { useId, useState, type CSSProperties } from "react";
import { formatStroopsToXlm as xlm } from "../../config/contracts";
import { replyCap } from "../../lib/mppChat";
import type { ChatController } from "../../lib/useChats";
import { Icon, type IconName } from "../Icon";
import { amount } from "./FirstMessage";
import type { Navigation } from "./navigation";

export const homeSections = [
  { id: "chat", name: "Chat", icon: "stream" },
  { id: "pricing", name: "Pricing", icon: "credits" },
  { id: "models", name: "Models", icon: "model" },
  { id: "how", name: "How it works", icon: "how" },
  { id: "privacy", name: "Privacy", icon: "guard" },
  { id: "faq", name: "FAQ", icon: "faq" },
] as const satisfies readonly { id: string; name: string; icon: IconName }[];

export type HomeSection = (typeof homeSections)[number]["id"];

interface SectionProps {
  section: Exclude<HomeSection, "chat">;
  chat: ChatController;
  nav: Navigation;
  select: (id: HomeSection) => void;
}

// Stellar Testnet run #10 paid 0.0053 XLM for 53 tokens on Qwen3 30B.
// This fallback is for the illustration only. It never populates a provider quote.
const recordedRate = 1_000n;

function Pricing({ chat, nav }: Pick<SectionProps, "chat" | "nav">) {
  const [length, setLength] = useState(53);
  const slider = useId();
  const quoted = !chat.checking && chat.price > 0n;
  const rate = quoted ? chat.price : recordedRate;
  const model = quoted ? chat.activeModel.shortName : "Qwen3 30B";
  const limit = Number(
    replyCap(Math.min(512, chat.current.settings.maxTokens), rate, chat.deposit) / rate,
  );
  const tokens = Math.min(length, limit);
  const cost = BigInt(tokens) * rate;
  return (
    <>
      <h2>What will I pay?</h2>
      <p className="sc-intro">
        Shorter replies cost less. The price depends on how many pieces of text, or tokens, the
        model writes.
      </p>
      <div className="sc-glass sc-price-example">
        <div className="sc-entry">
          <div className="sc-split">
            <strong>
              <Icon name="model" size={17} />
              {model}
            </strong>
            <span>{xlm(rate)} test XLM per token</span>
          </div>
          <div className="sc-split sc-price-total">
            <span>
              <output htmlFor={slider} aria-label="Example reply cost">
                {xlm(cost)}
              </output>{" "}
              XLM
            </span>
            <label htmlFor={slider}>
              {tokens} {tokens === 1 ? "token" : "tokens"}
            </label>
          </div>
          <input
            id={slider}
            type="range"
            min={limit ? 1 : 0}
            max={limit}
            value={tokens}
            disabled={limit <= 1}
            style={
              {
                "--fill": limit > 1 ? `${(100 * (tokens - 1)) / (limit - 1)}%` : "0%",
              } as CSSProperties
            }
            onChange={(event) => setLength(event.target.valueAsNumber)}
            aria-label="Example reply length in tokens"
          />
          <div className="sc-split">
            <button title="Change budget" onClick={() => nav.show("channel")}>
              Returned from {amount(chat.deposit)} XLM <Icon name="down" size={13} />
            </button>
            <output htmlFor={slider} aria-label="Example unused budget">
              {xlm(chat.deposit - cost)} XLM
            </output>
          </div>
        </div>
      </div>
      <p className="sc-price-note">
        {quoted
          ? "Example using the provider’s current Testnet rate."
          : `No quote for ${chat.activeModel.shortName}. This example uses a recorded Qwen3 30B rate.`}{" "}
        Network fees are separate.
        {!limit && " Increase the budget to cover one token."}
      </p>
    </>
  );
}

function Models({ chat }: { chat: ChatController }) {
  return (
    <>
      <h2>
        Pick a model
        <span className="sc-kite" />
      </h2>
      <p className="sc-intro">
        {chat.fromVault
          ? "Switch whenever you like, even in the middle of a chat. Your vault pays for all of them."
          : "Choose before you send your first message. You can start a new chat to switch models later."}
      </p>
      <div className="sc-model-choices" role="group" aria-label="Model for your next chat">
        {chat.modelOptions.map(({ slot, descriptor, selected, status, priceStroops }) => (
          <button
            key={slot}
            aria-pressed={selected}
            onClick={() => chat.selectModel(slot)}
            disabled={chat.busy}
            title={descriptor.name}
          >
            <Icon name={slot === 4 ? "gem" : "model"} size={42} />
            <span>
              <strong>
                {descriptor.shortName}
                {(status !== "ready" || !priceStroops) && (
                  <span className="sc-availability">
                    {status === "checking"
                      ? "Checking…"
                      : status === "offline"
                        ? "Offline"
                        : status === "mismatch"
                          ? "Needs provider"
                          : "No rate"}
                  </span>
                )}
              </strong>
              <small>
                {slot === 3
                  ? "For everyday questions, writing and code."
                  : slot === 4
                    ? "A smaller edition of Qwen3 tuned by Huihui."
                    : descriptor.summary}
              </small>
            </span>
            <span className="sc-model-tick">
              <Icon name="check" size={12} />
            </span>
          </button>
        ))}
      </div>
    </>
  );
}

function HowItWorks({ chat }: { chat: ChatController }) {
  if (chat.fromVault)
    return (
      <>
        <h2>
          One vault for every chat
          <span className="sc-kite" />
        </h2>
        <ol className="sc-home-list">
          <li>
            <strong>Fund it once</strong>
            <p>Your first message sets aside one balance. You can use free test credits.</p>
          </li>
          <li>
            <strong>Chat with any model</strong>
            <p>
              Later messages send right away, with no approval. Each chat shows what it has cost.
            </p>
          </li>
          <li>
            <strong>Withdraw the rest</strong>
            <p>
              Open <b>Vault</b> to add credits or return what you haven’t used to your wallet.
            </p>
          </li>
        </ol>
      </>
    );
  return (
    <>
      <h2>
        One budget per chat
        <span className="sc-kite" />
      </h2>
      <ol className="sc-home-list">
        <li>
          <strong>Ask a question</strong>
          <p>
            Pick a model and write your first message. You can try Starcast with free test credits.
          </p>
        </li>
        <li>
          <strong>Review the cost</strong>
          <p>
            Set aside a budget for the whole chat. You’ll see the most the first reply can cost
            before you send.
          </p>
        </li>
        <li>
          <strong>Get the rest back</strong>
          <p>
            Each reply shows what you spent. Choose <b>Settle</b> before closing the tab to return
            unused credits to your wallet.
          </p>
        </li>
      </ol>
    </>
  );
}

function Privacy({ chat }: { chat: ChatController }) {
  return (
    <>
      <h2>Who can read my chat?</h2>
      <p className="sc-intro">
        The AI provider can read your messages and replies. Leave out passwords, private keys and
        sensitive details.
      </p>
      <ul className="sc-home-list">
        <li>
          <Icon name="screen" size={22} />
          <strong>On this device</strong>
          <p>
            {chat.storage.unavailable
              ? `Recovery is unavailable. Keep this tab open until you ${chat.fromVault ? "withdraw" : "settle"}.`
              : chat.storage.remember
                ? "Saving history on this device is on. You can erase saved chats in data settings."
                : "This tab keeps a temporary copy for recovery. Saving chat history for future visits is off by default."}
          </p>
        </li>
        <li>
          <Icon name="ledger" size={22} />
          <strong>On Stellar</strong>
          <p>
            Payment records are public. The text of your conversation stays off the public ledger.
          </p>
        </li>
      </ul>
    </>
  );
}

const questions = [
  [
    "Do I need a card or a wallet?",
    "No card needed. Starcast can create a wallet in your browser and fill it with free test credits.",
  ],
  [
    "Am I spending real money?",
    "No. Starcast currently uses test XLM, free credits on Stellar’s test network. They have no cash value.",
  ],
  [
    "What if my budget runs out?",
    "Replies stop. You can add credits or finish the chat. Starcast asks before adding to your budget.",
  ],
  [
    "What happens if I close this tab?",
    "You may lose the details needed to get your balance back. Choose Settle before closing the tab.",
  ],
  [
    "Can I dispute a charge?",
    "A proven mismatch in the provider’s calculation can trigger a full refund. A wrong answer alone can’t.",
  ],
];

const vaultAnswers: Record<string, string> = {
  "What if my budget runs out?":
    "Replies stop. Top up the vault once and all your chats can continue. Starcast asks before adding to it.",
  "What happens if I close this tab?":
    "A session wallet keeps your vault in this browser, so it’s there when you return. With Freighter, withdraw before you close the tab.",
  "Can I dispute a charge?":
    "On OPML Verified models, a proven mismatch in the provider’s calculation returns the money to your vault. A wrong answer alone can’t. Unverified Relay replies can’t be disputed.",
};

function FAQ({ chat }: { chat: ChatController }) {
  const [open, setOpen] = useState(0);
  const id = useId();
  return (
    <>
      <h2>
        Common questions
        <span className="sc-kite" />
      </h2>
      <div className="sc-home-faq">
        {questions.map(([question, answer], i) => (
          <div key={question}>
            <button
              aria-expanded={open === i}
              aria-controls={`${id}-${i}`}
              onClick={() => setOpen(open === i ? -1 : i)}
            >
              {question}
              <Icon name="plus" size={18} />
            </button>
            <p id={`${id}-${i}`} hidden={open !== i}>
              {(chat.fromVault && vaultAnswers[question]) || answer}
            </p>
          </div>
        ))}
      </div>
    </>
  );
}

export function HomeSectionContent({ section, chat, nav, select }: SectionProps) {
  const backLink = section === "privacy" || section === "faq";
  return (
    <>
      {section === "pricing" && <Pricing chat={chat} nav={nav} />}
      {section === "models" && <Models chat={chat} />}
      {section === "how" && <HowItWorks chat={chat} />}
      {section === "privacy" && <Privacy chat={chat} />}
      {section === "faq" && <FAQ chat={chat} />}
      <div className="sc-home-actions">
        <button
          className={backLink ? "sc-text-action sc-mint" : "sc-primary"}
          onClick={() => select("chat")}
        >
          {backLink && <Icon name="send" className="sc-back" size={16} />}
          {section === "models"
            ? `Use ${chat.activeModel.shortName}`
            : section === "how"
              ? "Try a chat"
              : "Back to chat"}
          {!backLink && <Icon name="send" size={16} />}
        </button>
        {section === "pricing" && (
          <button className="sc-text-action" onClick={() => select("how")}>
            How it works
          </button>
        )}
        {(section === "models" || section === "how") && (
          <button className="sc-text-action" onClick={() => select("pricing")}>
            {section === "models" ? "See pricing" : "See an example"}
          </button>
        )}
        {section === "privacy" && (
          <button className="sc-text-action" onClick={() => nav.show("privacy")}>
            Data settings
          </button>
        )}
      </div>
    </>
  );
}
