import "../../styles/starcast.css";
import "./page.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createSwarm } from "../state";
import { SwarmPage } from "./SwarmPage";
import { SwarmContext } from "./useSwarm";

const swarm = createSwarm();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SwarmContext value={swarm}>
      <SwarmPage />
    </SwarmContext>
  </StrictMode>,
);

async function begin() {
  const options = new URLSearchParams(location.search);
  if (import.meta.env.DEV && options.has("rehearsal")) {
    const rehearsal = await import("./rehearsal");
    return rehearsal.start(swarm, options);
  }
  const live = await import("../live");
  return live.start(swarm);
}

begin().catch((reason: unknown) => {
  console.error(reason);
  swarm.set({ problem: "The AI can’t start here. Reload the page, or try a newer browser." });
});
