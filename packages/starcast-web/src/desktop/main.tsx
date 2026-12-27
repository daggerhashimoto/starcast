// First: the window waits for it.
import "./theme.js";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { App } from "./App.js";
import { host } from "./host.js";
import { services } from "./services.js";
import "./desktop.css";

document.documentElement.dataset.platform = host.platform;

/** The one screen without a way back: what a mistake in this page leaves of it. */
function Broken() {
  return (
    <main className="start">
      <header className="bar" data-tauri-drag-region />
      <div className="in-start" role="alert">
        <h1>Something went wrong</h1>
        <p>Your chats and your balance are safe. Open payments settle by themselves.</p>
        <button type="button" className="btn main-btn big" onClick={() => location.reload()}>Try Again</button>
      </div>
    </main>
  );
}

const { keychain, wallet } = services();
// First, so that nobody with a wallet sees the setup for a moment.
await keychain.look();
await wallet.resume();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary fallback={<Broken />}>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
