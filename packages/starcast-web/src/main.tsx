import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { TransferReviewDialog } from "./components/TransferReviewDialog.js";
import "./styles/app.css";

const themeKey = "starcast.v2.theme";
let initialTheme = "dark";
try {
  if (localStorage.getItem(themeKey) === "light") initialTheme = "light";
} catch {
  // Storage can be disabled. The theme still works for this tab.
}
document.documentElement.dataset.theme = initialTheme;

function toggleTheme() {
  const root = document.documentElement;
  const next = root.dataset.theme === "light" ? "dark" : "light";
  // Keep hover transitions from fading text across the opposite theme's background.
  root.classList.add("changing-theme");
  root.dataset.theme = next;
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("changing-theme")));
  try {
    localStorage.setItem(themeKey, next);
  } catch {
    // Keep the in-memory selection.
  }
  return next === "light";
}

function Recovery() {
  return (
    <main className="recovery">
      <section role="alert">
        <h1>Starcast couldn’t display this page</h1>
        <p>Reload the page to try again.</p>
        <p className="notice warning">
          Reloading clears this tab’s Freighter signing key. Reconnect and open Receipts to pay sellers and close channels.
          If a seller doesn’t respond, choose Review refund options to request closure.
          Return after the waiting period to claim any refund.
        </p>
        <button className="btn primary" type="button" onClick={() => window.location.reload()}>Reload page</button>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary fallback={<Recovery />}>
      <App onToggleTheme={toggleTheme} />
      <TransferReviewDialog />
    </ErrorBoundary>
  </StrictMode>,
);
