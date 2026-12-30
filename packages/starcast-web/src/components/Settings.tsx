import type { V2ChatHook } from "../hooks/index.js";
import { Popup } from "./Popup.js";
import { Icon } from "./StarcastIcon.js";
import { Toggle } from "./ui.js";

import { downloadJson } from "./download.js";

/** Everything that is set once and then left alone, in one place on every page. */
export function Settings({ chat, light, toggleTheme }: { chat: V2ChatHook; light: boolean; toggleTheme: () => void }) {
  return (
    <Popup label="Settings" className="settings-menu" buttonClass="icon-btn" title="Settings" rows="button:enabled"
      button={<Icon name="tune" size={17} label="Settings" />}>
      {() => (
        <>
          <label className="setting">
            <span><strong>Light theme</strong></span>
            <Toggle checked={light} label="Light theme" onChange={toggleTheme} />
          </label>
          <label className="setting">
            <span><strong>Require encryption</strong>
              <small>Applies to paid chats only.</small></span>
            <Toggle checked={chat.requireE2ee} label="Require encryption" onChange={chat.setRequireE2ee} />
          </label>
          <label className="setting">
            <span><strong>Save chat history</strong>
              <small>{chat.keepsHistory ? "This browser encrypts your chats, activity, profiles and saved models. Turning history off deletes those copies." :
                "Chats, activity and saved models last until you close this tab. You can still recover open payments."}</small></span>
            <Toggle checked={chat.keepsHistory} label="Save chat history" onChange={chat.setKeepsHistory} />
          </label>
          <button type="button" className="setting" disabled={chat.chats.length === 0}
            onClick={() => downloadJson(`starcast-chats-${new Date().toISOString().slice(0, 10)}.json`, chat.exportChats())}>
            <span><strong>Export chats</strong><small>Download chats as JSON. Wallet keys stay out of the file.</small></span>
            <Icon name="download" size={17} />
          </button>
        </>
      )}
    </Popup>
  );
}
