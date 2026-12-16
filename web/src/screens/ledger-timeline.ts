import type { MessageView } from "@olorinm/agent-ui/pages";
import type { PartnerThread } from "../api/client";
import type { LedgerFold } from "../api/ledger";

export function liveDiscussions(thread?: PartnerThread, fold?: LedgerFold) {
  const pending = thread?.discussions ?? (thread?.discussion ? [thread.discussion] : []);
  return pending.filter(round => !fold?.items.some(item => {
    const seen = item.display?.discussion;
    return !item.redacted && seen?.discussionId === round.discussionId && seen.round >= round.round;
  }));
}

interface Root<E> { at: string; views: MessageView[]; source?: string | null | undefined; id?: string; entry?: E }

/** Time orders rows. Only ledger identity can associate an opening or hide a completed handoff. */
export function composeTimeline<E>(fold: LedgerFold | undefined, conversation: MessageView[], roots: Root<E>[],
  hasOlder: boolean, threadsFrom: string) {
  const times = new Map<string, string>(), attached = new Map<string, E[]>(), hidden = new Set<string>();
  const users = new Set(conversation.filter(m => m.role === "user").map(m => m.id));
  const extra: { at: string; message: MessageView; entries: E[] }[] = [];
  for (const root of roots) {
    if (root.entry && root.source && users.has(root.source)) {
      attached.set(root.source, [...attached.get(root.source) ?? [], root.entry]);
    } else if (root.entry) {
      // Legacy or paged-out source. Leave a stand-alone entry until the actual source is available.
      extra.push({ at: root.at, message: { id: "thread:" + root.id, role: "assistant" }, entries: [root.entry] });
    }
    for (const message of root.views) extra.push({ at: root.at, message, entries: [] });
  }
  for (const item of fold?.items ?? []) {
    times.set(item.eventId, item.at);
    times.set("approvals:" + item.eventId, item.at);
    if (item.turnId && !times.has("turn:" + item.turnId)) times.set("turn:" + item.turnId, item.at);
  }
  for (const turn of fold?.turns.values() ?? []) {
    const at = turn.inputEventIds.map(id => times.get(id)).find(Boolean);
    if (at) times.set("turn:" + turn.turnId, at);
    if (turn.state === "completed" && !turn.error && turn.inputEventIds.some(id => attached.has(id)))
      hidden.add("turn:" + turn.turnId);
  }
  let latest = "";
  const timed = conversation.map(message => {
    const at = /^(pending|inflight):/.test(message.id) ? "\uffff" : times.get(message.id) ?? times.get(message.id.split(":")[0]!) ?? "";
    if (at > latest) latest = at;
    return { at: latest, message, entries: attached.get(message.id) ?? [] };
  });
  const oldest = timed[0]?.at, since = hasOlder ? oldest : threadsFrom;
  const rows = [...timed.filter(row => !hidden.has(row.message.id) && (hasOlder || row.at >= threadsFrom || row.entries.length)),
    ...extra.filter(row => since !== undefined && row.at >= since)]
    .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
  return { oldest, rows };
}
