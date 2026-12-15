// Product lifecycle, adapted from OpenGrove main.tsx at 8b365ed.
// Shared frontend components intentionally have no reload/storage/network behavior.
const reloadBlockers = new Set<symbol>();
export function blockBuildReload(blocked: boolean) {
  const key = Symbol();
  if (blocked) reloadBlockers.add(key);
  return () => { reloadBlockers.delete(key); };
}
// A version change must never navigate away from an open conversation. Offer an explicit refresh once
// per build and check blockers again when it is clicked, as a draft may have appeared in the meantime.
export function startBuildVersionWatcher(
  currentBuildId: string, notify: (refresh: () => boolean) => void, canReload: () => boolean,
) {
  if (!currentBuildId || currentBuildId === "dev") return () => {};
  const controller = new AbortController();
  let offered = "", checking = false, reloading = false;
  const ready = () => !controller.signal.aborted && !document.hidden && !reloading && !reloadBlockers.size && canReload();
  const check = async () => {
    if (checking || !ready()) return;
    checking = true;
    try {
      const response = await fetch("/version.json", { cache: "no-store", signal: controller.signal });
      if (!response.ok) return;
      const { buildId } = await response.json() as { buildId?: unknown };
      if (typeof buildId !== "string" || !buildId || controller.signal.aborted) return;
      if (buildId === currentBuildId) { offered = ""; return; }
      if (offered === buildId || !ready()) return;
      offered = buildId;
      notify(() => {
        if (offered !== buildId || !ready()) return false;
        reloading = true;
        window.location.reload();
        return true;
      });
    } catch { /* A failed version check can wait for the next poll. */ }
    finally { checking = false; }
  };
  const timer = window.setInterval(check, 20_000);
  document.addEventListener("visibilitychange", check);
  return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", check); };
}
