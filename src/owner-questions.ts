import type { HostCall, WorkSessions } from "@agent-router/server";
import type { DurableStore } from "./store.js";

/**
 * Where the owner is asked when the run that needs the approval has no owner conversation of its own: a card in
 * another conversation, which belongs to no run. `open` throws when there is nowhere to ask.
 */
export interface ApprovalDesk {
  /**
   * `connection` and `arguments` belong to a connector operation; a card that passes on what a partner's kernel asks
   * has only its text. `choices` are the answers offered when they are not the desk's own approve and deny.
   */
  open(card: { id: string; summary: string; command?: string; deadlineAt: string | null; connection?: string; arguments?: unknown; choices?: Array<{ id: string; label: string; outcome?: "approved" | "rejected" | "answered" }> }): Promise<void>;
  choice?(id: string): Promise<string | undefined>;
  status(id: string): Promise<"pending" | "approved" | "denied" | "expired">;
  withdraw(id: string): Promise<void>;
}

type Presentation = Omit<Parameters<WorkSessions["request"]>[0], "eventId" | "expiresAt" | "kind" | "choices">;
type Card = Parameters<ApprovalDesk["open"]>[0];

/** Router owns the durable answer. A missing or withdrawn request can never authorize a side effect. */
export function confirmation(work: WorkSessions, id: string) {
  const card = work.lookupRequest(id);
  if (!card || card.status === "expired" || card.status === "withdrawn") return "expired";
  return card.status === "pending" ? "pending" : card.choice === "confirm" ? "confirmed" : "rejected";
}

export function ownerDesk(work: () => Promise<WorkSessions>, present: (card: Card, work: WorkSessions) => Presentation) {
  const request = async (id: string) => (await work()).lookupRequest(id) ?? undefined;
  return {
    open: async (card: Card) => {
      const sessions = await work();
      sessions.request({ ...present(card, sessions), eventId: card.id, kind: "approval", expiresAt: card.deadlineAt,
        choices: card.choices ?? [{ id: "allow", label: "批准这次操作" }, { id: "deny", label: "拒绝这次操作", style: "danger" }] });
    },
    request,
    choice: async (id: string) => {
      const result = await request(id);
      return result?.status === "answered" ? result.choice : undefined;
    },
    status: async (id: string) => {
      const result = await request(id);
      if (!result || result.status === "expired") return "expired" as const;
      if (result.status === "pending") return "pending" as const;
      return result.status !== "answered" ? "expired" : result.choice === "allow" ? "approved" : result.choice === "deny" ? "denied" : "pending";
    },
    withdraw: async (id: string) => { (await work()).withdrawRequest(id); },
  } satisfies ApprovalDesk & { request: typeof request };
}

// Only questions tied to a Host call die with it. Permission and rule proposals outlive their proposing run.
export function callPending(record: { deadlineAt: string | null; callId: string }, calls: HostCall[]) {
  return (record.deadlineAt === null || Date.parse(record.deadlineAt) > Date.now()) && calls.some(call => call.id === record.callId && call.status === "pending");
}

/** Claim a transition before acting. Existing collections keep their own durable recovery phases. */
export function transition<T extends { status: string }>(store: DurableStore, collection: string, id: string,
  from: T["status"], to: T["status"], patch: Partial<T> = {}) {
  return store.transaction(() => {
    const current = store.get<T>(collection, id);
    if (current?.status !== from) return undefined;
    const next = { ...current, ...patch, status: to };
    store.set(collection, id, next);
    return next;
  });
}

/** Concurrent polls share one attempt. After failure or restart the durable record decides what can be retried. */
export class Settlements {
  private readonly active = new Map<string, Promise<void>>();
  run(id: string, settle: () => Promise<void>) {
    const current = this.active.get(id);
    if (current) return current;
    const work = Promise.resolve().then(settle).finally(() => this.active.delete(id));
    this.active.set(id, work);
    return work;
  }
  async waitFor(prefix: string) {
    await Promise.all([...this.active].filter(([id]) => id.startsWith(prefix)).map(([, work]) => work));
  }
}
