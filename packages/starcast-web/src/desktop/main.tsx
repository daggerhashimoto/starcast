// First: the window waits for it.
import "./theme.js";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { TransferReviewDialog } from "../components/TransferReviewDialog.js";
import { App } from "./App.js";
import { host, isMac } from "./host.js";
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
        <p>Reopen Starcast to try again. Check Activity for any pending payments before retrying a request.</p>
        <button type="button" className="btn main-btn big" onClick={() => location.reload()}>Try Again</button>
      </div>
    </main>
  );
}

/** The system may ask the user before it hands over the key, and they may take their time. */
function Waiting() {
  return (
    <main className="start">
      <header className="bar" data-tauri-drag-region />
      <div className="in-start" role="status">
        <p>{isMac ? "Waiting for your keychain…" : "Opening your wallet…"}</p>
      </div>
    </main>
  );
}

const root = createRoot(document.getElementById("root")!);
// Most of the time the answer is there long before this.
const waiting = setTimeout(() => root.render(<Waiting />), 700);
const { keychain, wallet } = services();
// First, so that nobody with a wallet sees the setup for a moment.
await keychain.look();
await wallet.resume();
clearTimeout(waiting);

root.render(
  <StrictMode>
    <ErrorBoundary fallback={<Broken />}>
      <App />
      <TransferReviewDialog />
    </ErrorBoundary>
  </StrictMode>,
);
