import type { FreeRelayHook, SearchChoice, V2ChatHook } from "../hooks/index.js";
import type { SearchProgress, SearchStage } from "../lib/web_search.js";
import { SEARCH_PAUSED } from "./Attachments.js";
import { plural } from "./format.js";
import { Icon } from "./StarcastIcon.js";

function explain(choice: SearchChoice, chat: V2ChatHook, provider: string) {
  switch (choice) {
    case "on": return `Web search is on. The model decides when to use it, and its queries go to ${provider}.`;
    case "off": return `Let the model search the web. Its queries go to ${provider}.`;
    case "paused": return SEARCH_PAUSED;
    case "unavailable": return "This model can’t search the web";
    case "seller": return chat.e2eeActive ?
      "Web search isn’t available on end-to-end encrypted GPUs: a server would have to read your messages. Free relay models can search." :
      "Only free relay models can search the web";
  }
}

/** Stays in place, but off, where a model cannot search. Missing where nobody can. */
export function SearchToggle({ chat, relay }: { chat: V2ChatHook; relay: FreeRelayHook }) {
  if (!relay.search || relay.models.length === 0) return null;
  const { search } = chat;
  const isOn = search === "on" || search === "paused";
  return (
    <button type="button" className="tool-toggle" aria-label="Search" aria-pressed={isOn} data-paused={search === "paused" || undefined}
      title={explain(search, chat, relay.search.provider)} disabled={search === "seller" || search === "unavailable"}
      onClick={() => chat.setSearch(!isOn)}>
      <Icon name="globe" size={15} /><span className="tool-label">Search</span>
    </button>
  );
}

const stages: Record<SearchStage, string> = {
  planning: "Planning the search",
  searching: "Searching the web",
  reading: "Reading pages",
  following_up: "Following up",
  verifying: "Checking the sources",
};
const order = Object.keys(stages) as SearchStage[];

/** What a search is doing right now, in place of a reply that has not begun. */
export function SearchActivity({ progress }: { progress: SearchProgress }) {
  const { stage, queries, domains, count } = progress;
  const detail = domains.length > 0 ? domains.join(", ") : queries.map(query => `“${query}”`).join(", ");
  const step = order.indexOf(stage);
  return (
    <div className="search-activity" data-stage={stage}>
      <Icon name="globe" size={17} className="search-icon" />
      <span className="search-text" role="status">
        <strong>{stage === "reading" && count ? `Reading ${plural(count, "page")}` : stages[stage]}</strong>
        {detail && <span className="search-detail">{detail}</span>}
      </span>
      <span className="search-steps" aria-hidden="true">
        {order.map((name, i) => <i key={name} className={i < step ? "done" : i === step ? "current" : ""} />)}
      </span>
    </div>
  );
}
