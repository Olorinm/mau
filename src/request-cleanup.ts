import { setImmediate as yieldLoop } from "node:timers/promises";
import type { DurableStore } from "./store.js";

type Binding = { requestKey?: string; runId?: string };

/** Capture a high-water mark before yielding. Recheck Router's durable dispatch markers on every page.
 * A submission always writes its marker before calling BusinessHost, even during startup. */
export async function cleanRequests(store: DurableStore, load: (agent: string) => Promise<Binding[]>, signal: AbortSignal) {
  const until = Number(store.db.prepare("SELECT max(rowid) last FROM documents").get()?.last ?? 0);
  const page = store.db.prepare(`SELECT id FROM documents
    WHERE collection='business_run_requests' AND id>? AND rowid<=? ORDER BY id LIMIT 16`);
  const link = store.db.prepare(`UPDATE documents SET value=json_set(value,'$.requestId',?)
    WHERE collection='business_turn_inputs' AND id=? AND json_extract(value,'$.requestId') IS NULL`);
  let after = "";
  while (!signal.aborted) {
    await yieldLoop();
    if (signal.aborted) return;
    const rows = page.all(after, until);
    if (!rows.length) return;
    after = String(rows.at(-1)!.id);
    const groups = new Map<string, string[]>();
    for (const row of rows) {
      const id = String(row.id), agent = id.split(":")[0]!;
      const ids = groups.get(agent) ?? [];
      ids.push(id);
      groups.set(agent, ids);
    }
    for (const [agent, ids] of groups) {
      let bindings: Binding[];
      try { bindings = await load(agent); }
      catch { continue; } // An unavailable ledger is not evidence that a request was abandoned.
      if (signal.aborted) return;
      store.transaction(() => {
        for (const id of ids) {
          const binding = bindings.find(b => b.requestKey && id.endsWith(":" + b.requestKey));
          if (!binding) store.delete("business_run_requests", id);
          else if (binding.runId) {
            // Older installations persisted no reverse link. Restore it for later terminal observation.
            const scope = id.split(":", 2).join(":");
            link.run(id, scope + ":" + binding.runId);
          }
        }
      });
    }
  }
}
