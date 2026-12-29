import { useSyncExternalStore } from "react";

type ThemePreference = "system" | "light" | "dark";
const storageKey = "mau.theme";
let current: ThemePreference = "system";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

try {
  const saved = localStorage.getItem(storageKey);
  if (saved === "light" || saved === "dark") current = saved;
} catch {
  // Preferences can still be changed for this page when storage is unavailable.
}

export function applyTheme() {
  const theme = current === "system" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : current;
  document.documentElement.dataset.theme = theme;
  window.dispatchEvent(new Event("mau:layout"));
  // The bar a phone or an installed app draws around the page has the page's colour.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#1f1f1d" : "#f9f9fa");
}

export function watchSystemTheme() {
  const media = matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", applyTheme);
  // Private apps open in a separate window and share the console preference.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey && event.key !== null) return;
    current = event.newValue === "light" || event.newValue === "dark" ? event.newValue : "system";
    for (const listener of listeners) listener();
    applyTheme();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    media.removeEventListener("change", applyTheme);
    window.removeEventListener("storage", onStorage);
  };
}

export function useThemePreference() {
  const preference = useSyncExternalStore(
    subscribe,
    () => current,
    () => "system" as ThemePreference,
  );
  return [
    preference,
    (value: string) => {
      if (value !== "system" && value !== "light" && value !== "dark") return;
      current = value;
      for (const listener of listeners) listener();
      try {
        localStorage.setItem(storageKey, value);
      } catch {
        /* Keep the page preference. */
      }
      applyTheme();
    },
  ] as const;
}
