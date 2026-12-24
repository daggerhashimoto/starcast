import { useRef } from "react";
import type { ChatController } from "../../lib/useChats";
import { amount, Composer, quickPrompts } from "./Composer";
import { useDraftActions } from "./useDraftActions";
import { channelBalance } from "../../lib/useChats";
import { describeOnChainModel } from "../../config/models";
import { Icon } from "../Icon";
import { Orbit } from "./Orbit";
import type { Navigation } from "./navigation";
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
  const open = chat.chats.filter((c) => c.channel && !c.settlement?.result);
  const entry = useRef<HTMLDivElement>(null);
  return (
    <section
      className={`sc-home${departure ? " is-leaving" : ""}`}
      inert={!!departure}
      aria-hidden={departure ? true : undefined}
      style={departure?.scene}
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
                {chat.isFreeMode
                  ? "Start chatting free right away — no card or wallet needed. Connect a wallet for higher daily limits or pay per token on Stellar."
                  : "Set a budget and pay as you go. Get your unused credits back when you finish the chat."}
              </p>
            </div>
            <div ref={entry} className="sc-home-entry">
              <Composer
                editor={editor}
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
                    {amount(open.reduce((sum, c) => sum + channelBalance(c), 0n))} XLM left in this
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
              !chat.slotMismatch &&
              !chat.current.error &&
              !chat.current.draft && (
                <div className="sc-starters">
                  {quickPrompts.map(({ label, prompt }) => (
                    <button
                      className="sc-text-action"
                      key={label}
                      onClick={() => editor.reuse(prompt)}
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
