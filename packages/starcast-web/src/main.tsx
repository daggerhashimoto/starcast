import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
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

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App onToggleTheme={toggleTheme} />
  </StrictMode>,
);
