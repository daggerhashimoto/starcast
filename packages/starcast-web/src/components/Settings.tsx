import type { V2ChatHook } from "../hooks/index.js";
import { Popup } from "./Popup.js";
import { Icon } from "./StarcastIcon.js";
import { Toggle } from "./ui.js";

/** Hands over all chats as a file. The browser reads it on its own time. */
function download(json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `starcast-chats-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Everything that is set once and then left alone, in one place on every page. */
export function Settings({ chat, light, toggleTheme }: { chat: V2ChatHook; light: boolean; toggleTheme: () => void }) {
  return (
    <Popup label="Settings" className="settings-menu" buttonClass="icon-btn" title="Settings" rows="button:enabled"
      button={<Icon name="tune" size={17} label="Settings" />}>
      {() => (
        <>
          <div className="setting">
            <span><strong>Light theme</strong></span>
            <Toggle checked={light} label="Light theme" onChange={toggleTheme} />
          </div>
          <div className="setting">
            <span><strong>Require encryption</strong>
              <small>{chat.usesRelay ? "For paid GPUs only. It doesn’t cover the free relay." : "Only chat with sellers that encrypt."}</small></span>
            <Toggle checked={chat.requireE2ee} label="Require encryption" onChange={chat.setRequireE2ee} />
          </div>
          <div className="setting">
            <span><strong>Save chat history</strong>
              <small>{chat.keepsHistory ? "Kept encrypted in this browser." : "Off. Chats end with this page."}</small></span>
            <Toggle checked={chat.keepsHistory} label="Save chat history" onChange={chat.setKeepsHistory} />
          </div>
          <button type="button" className="setting" aria-label="Export chats" disabled={chat.chats.length === 0}
            onClick={() => download(chat.exportChats())}>
            <span><strong>Export chats</strong><small>A JSON file. It has no keys in it, and is not encrypted.</small></span>
            <Icon name="download" size={17} />
          </button>
        </>
      )}
    </Popup>
  );
}
