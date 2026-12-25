import { useId, useState, type CSSProperties } from "react";
import { PROOF } from "../../config/labels";
import type { ChatController } from "../../lib/useChats";
import { Icon, type IconName } from "../Icon";
import { ModelsAndPricing } from "./ModelsAndPricing";
import type { Navigation } from "./navigation";

export const homeSections = [
  { id: "chat", name: "Chat", icon: "stream" },
  { id: "models", name: "Models & pricing", icon: "model" },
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

/** The balance at each step, drawn as light: all of it, partly spent, and what goes back. */
function Balance({ step }: { step: "full" | "spent" | "back" }) {
  return (
    <span className={`sc-step-light is-${step}`} aria-hidden="true">
      {Array.from({ length: 30 }, (_, i) => (
        <i key={i} style={{ "--i": i } as CSSProperties} />
      ))}
    </span>
  );
}

function HowItWorks({ chat }: { chat: ChatController }) {
  if (chat.fromVault)
    return (
      <>
        <h1>
          One vault for every chat
          <span className="sc-kite" />
        </h1>
        <ol className="sc-home-list">
          <li>
            <strong>Fund it once</strong>
            <p>Your first message sets aside one balance. You can use free test credits.</p>
            <Balance step="full" />
          </li>
          <li>
            <strong>Chat with any model</strong>
            <p>
              Later messages send right away, with no approval. Each chat shows what it has cost.
            </p>
            <Balance step="spent" />
          </li>
          <li>
            <strong>Withdraw the rest</strong>
            <p>
              Open <b>Vault</b> to add credits or return what you haven’t used to your wallet.
            </p>
            <Balance step="back" />
          </li>
        </ol>
      </>
    );
  return (
    <>
      <h1>
        One budget per chat
        <span className="sc-kite" />
      </h1>
      <ol className="sc-home-list">
        <li>
          <strong>Ask a question</strong>
          <p>
            Pick a model and write your first message. You can try Starcast with free test credits.
          </p>
          <Balance step="full" />
        </li>
        <li>
          <strong>Review the cost</strong>
          <p>
            Set aside a budget for the whole chat. You’ll see the most the first reply can cost
            before you send.
          </p>
          <Balance step="spent" />
        </li>
        <li>
          <strong>Get the rest back</strong>
          <p>
            Each reply shows what you spent. Choose <b>Settle</b> before closing the tab to return
            unused credits to your wallet.
          </p>
          <Balance step="back" />
        </li>
      </ol>
    </>
  );
}

function Privacy({ chat }: { chat: ChatController }) {
  return (
    <>
      <h1>Who can read my chat?</h1>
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
        {chat.webSearchInfo?.enabled && (
          <li>
            <Icon name="search" size={22} />
            <strong>Web search</strong>
            <p>
              When a free model needs current facts, it may send a short search query to{" "}
              {chat.webSearchInfo.providerName}. Attached files and chat history aren’t sent to
              search.
              {chat.webSearchInfo.privacyUrl && (
                <>
                  {" "}
                  <a
                    className="sc-mint"
                    href={chat.webSearchInfo.privacyUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                  >
                    Privacy policy
                  </a>
                </>
              )}
            </p>
          </li>
        )}
      </ul>
    </>
  );
}

const questions = [
  [
    "Do I need a card or a wallet?",
    "No card needed. Starcast can create a wallet in your browser, fill it with free test XLM for network fees and swap some for test USDC.",
  ],
  [
    "Am I spending real money?",
    "No. Starcast pays in test USDC on Stellar’s test network, and network fees use test XLM. Neither has cash value.",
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
    `On models marked “${PROOF.OpmlVerified.label}”, a proven mismatch in the provider’s calculation returns the money to your vault. A wrong answer alone can’t. Relay replies can’t be disputed.`,
};

function FAQ({ chat }: { chat: ChatController }) {
  const [open, setOpen] = useState(0);
  const id = useId();
  return (
    <>
      <h1>
        Common questions
        <span className="sc-kite" />
      </h1>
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
  if (section === "models") {
    return <ModelsAndPricing chat={chat} nav={nav} onUse={() => select("chat")} />;
  }
  const backLink = section === "privacy" || section === "faq";
  return (
    <>
      {section === "how" && <HowItWorks chat={chat} />}
      {section === "privacy" && <Privacy chat={chat} />}
      {section === "faq" && <FAQ chat={chat} />}
      <div className="sc-home-actions">
        <button
          className={backLink ? "sc-text-action sc-mint" : "sc-primary"}
          onClick={() => select("chat")}
        >
          {backLink && <Icon name="send" className="sc-back" size={16} />}
          {section === "how" ? "Try a chat" : "Back to chat"}
          {!backLink && <Icon name="send" size={16} />}
        </button>
        {section === "how" && (
          <button className="sc-text-action" onClick={() => select("models")}>
            Models &amp; pricing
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
