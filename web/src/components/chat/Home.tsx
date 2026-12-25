import { useRef } from "react";
import { hasOpenChannel, openBalances, type ChatController } from "../../lib/useChats";
import { Composer, quickPrompts } from "./Composer";
import { useDraftActions } from "./useDraftActions";
import { useFileAttachments } from "./useFileAttachments";
import { describeOnChainModel } from "../../config/models";
import { Icon } from "../Icon";
import { Orbit } from "./Orbit";
import type { Navigation } from "./navigation";
import { sendLight } from "./ribbonLight";
import type { Departure } from "./useChatEntrance";

export function Home({
  chat,
  nav,
  offline,
  departure,
  onDepart,
}: {
  chat: ChatController;
  nav: Navigation;
  offline: boolean;
  departure: Departure | null;
  onDepart: (entry: HTMLDivElement) => void;
}) {
  const editor = useDraftActions(chat);
  const files = useFileAttachments(chat, !!departure);
  const open = chat.chats.filter(hasOpenChannel);
  const entry = useRef<HTMLDivElement>(null);
  return (
    <section
      className={`sc-home${departure ? " is-leaving" : ""}${files.dragging ? " is-dropping" : ""}`}
      inert={!!departure}
      aria-hidden={departure ? true : undefined}
      style={departure?.scene}
      {...files.dragProps}
    >
      <Orbit
        chat={chat}
        nav={nav}
        leaving={!!departure}
        focusDraft={() => editor.input.current?.focus()}
      >
        {(select) => (
          <>
            <div className="sc-copy">
              <h1>
                AI without a<br />
                subscription
                <span className="sc-kite" />
              </h1>
              <p>
                {chat.free?.only
                  ? "Chat with open models for free. No card, no account and no deposit."
                  : chat.free
                    ? "Start with free replies from this relay. After that, pay as you go, with any model."
                    : chat.fromVault
                      ? "Fund one vault and pay as you go with any model. Withdraw what you don’t use."
                      : "Set a budget and pay as you go. Get your unused credits back when you finish the chat."}
              </p>
            </div>
            <div ref={entry} className="sc-home-entry">
              <Composer
                editor={editor}
                files={files}
                chat={chat}
                nav={nav}
                onExplore={select}
                offline={offline}
                onFirstSend={() => onDepart(entry.current!)}
              />
            </div>
            {open.length ? (
              <div className="sc-resume sc-split">
                <div>
                  <strong>
                    {open.length > 1
                      ? `${open.length} open channels`
                      : `Open channel #${open[0].channel?.channelId}`}
                  </strong>
                  <p>
                    {open.length === 1 && open[0].channel
                      ? `${describeOnChainModel(open[0].channel.model).shortName} · `
                      : ""}
                    {openBalances(open, chat.appConfig)} left in this
                    tab
                  </p>
                </div>
                <button
                  className="sc-text-action sc-mint"
                  onClick={() =>
                    open.length > 1 ? nav.show("history") : nav.selectChat(open[0].id)
                  }
                >
                  {open.length > 1 ? "Open chats" : "Resume chat"}
                  <Icon name="send" size={16} />
                </button>
              </div>
            ) : (
              !offline &&
              !chat.checking &&
              !chat.slotMismatch &&
              !chat.current.error &&
              !chat.hasUserInput && (
                <div className="sc-starters">
                  {quickPrompts.map(({ label, prompt }) => (
                    <button
                      className="sc-text-action"
                      key={label}
                      onClick={() => {
                        sendLight(0.9);
                        editor.reuse(prompt);
                      }}
                    >
                      <Icon name="send" size={14} />
                      {label}
                    </button>
                  ))}
                </div>
              )
            )}
          </>
        )}
      </Orbit>
    </section>
  );
}
