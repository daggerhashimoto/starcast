/**
 * Keeps `data-theme` on the document at `light` or `dark`. The app shows its window once that is there,
 * in the colour of the theme, so this is the first module to run and it waits for nothing.
 */

export const THEMES = ["System", "Light", "Dark"] as const;
export type Theme = (typeof THEMES)[number];

const systemIsLight = matchMedia("(prefers-color-scheme: light)");
let chosen: Theme = "System";

export function showTheme(theme: Theme): void {
  chosen = theme;
  const isLight = theme === "System" ? systemIsLight.matches : theme === "Light";
  document.documentElement.dataset.theme = isLight ? "light" : "dark";
}

function stored(): Theme {
  try {
    // Where `usePreference("theme")` keeps it.
    const value = localStorage.getItem("starcast.desktop.theme");
    return THEMES.find((theme) => theme === value) ?? "System";
  } catch {
    return "System";
  }
}

showTheme(stored());
systemIsLight.addEventListener("change", () => showTheme(chosen));
