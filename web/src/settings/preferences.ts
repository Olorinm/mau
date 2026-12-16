import { useSyncExternalStore } from "react";
import { request } from "../api/http";
import type { PermissionMode } from "../api/client";
import "./preferences.css";

export interface Preferences {
  "updates.auto": boolean;
  "ui.fontSize": "small" | "standard" | "large";
  "ui.readingWidth": "standard" | "wide";
  "session.autoRotate": "saving" | "balanced" | "long" | "off";
  /** Threads the owner opened or wrote in, and the Leader's own. */
  "threads.autoHideOwnerAfter": "2h" | "24h" | "7d";
  /** Threads one partner opened to hand work to another. */
  "threads.autoHideDelegatedAfter": "immediate" | "2h" | "24h";
  "partners.defaultPermissionMode": PermissionMode;
}
export type PreferenceKey = keyof Preferences;

export const defaultPreferences: Preferences = {
  "updates.auto": true,
  "ui.fontSize": "standard",
  "ui.readingWidth": "standard",
  "session.autoRotate": "balanced",
  "threads.autoHideOwnerAfter": "24h",
  "threads.autoHideDelegatedAfter": "immediate",
  "partners.defaultPermissionMode": "default",
};

const endpoint = "/_mau/v1/preferences";
interface Snapshot {
  version: number;
  data: Preferences;
}
let current = defaultPreferences;
let state: "pending" | "ready" | "error" = "pending";
export function usePreferenceState() {
  return useSyncExternalStore(subscribe, () => state);
}
const listeners = new Set<() => void>();
let reload: (() => Promise<void>) | undefined;
export function refreshPreferences() {
  return reload?.();
}
let write: ((changes: Record<string, string | boolean | null>) => void) | undefined;
function render(prefs: Preferences) {
  current = prefs;
  document.documentElement.dataset.mauFont = prefs["ui.fontSize"];
  document.documentElement.dataset.mauReading = prefs["ui.readingWidth"];
  listeners.forEach((listener) => listener());
}
export function connectPreferences(token: string, failed: () => void) {
  state = "pending";
  let version = -1,
    closed = false,
    pending = Promise.resolve();
  const receive = (result: Snapshot) => {
    if (closed || result.version <= version) return;
    state = "ready";
    version = result.version;
    render({ ...defaultPreferences, ...result.data });
  };
  const refresh = () =>
    request<Snapshot>(endpoint, { token })
      .then(receive)
      .catch(() => {
        if (!closed && version < 0) {
          state = "error";
          listeners.forEach(listener => listener());
        }
      });
  reload = refresh;
  const focus = () => {
    if (!document.hidden) void refresh();
  };
  write = (changes) => {
    pending = pending
      .then(async () => {
        if (version < 0) await refresh();
        if (closed) return;
        if (version < 0) throw Error("preferences_unavailable");
        const confirmBypass = changes["partners.defaultPermissionMode"] === "bypass";
        receive(
          await request<Snapshot>(endpoint, {
            token,
            method: "PATCH",
            body: { changes, version, ...(confirmBypass ? { confirmBypass: true } : {}) },
          }),
        );
      })
      .catch(() => {
        if (!closed) {
          failed();
          void refresh();
        }
      });
  };
  void refresh();
  const timer = setInterval(focus, 15000);
  window.addEventListener("focus", focus);
  return () => {
    closed = true;
    clearInterval(timer);
    window.removeEventListener("focus", focus);
    reload = undefined;
    state = "pending";
    write = undefined;
    render(defaultPreferences);
  };
}
export function setPreference<K extends PreferenceKey>(key: K, value: Preferences[K]) {
  write?.({ [key]: value });
}
export function resetPreferences(keys: readonly PreferenceKey[]) {
  write?.(Object.fromEntries(keys.map((key) => [key, null])));
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export function usePreferences() {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => defaultPreferences,
  );
}
export function usePreference<K extends PreferenceKey>(key: K) {
  return usePreferences()[key];
}
