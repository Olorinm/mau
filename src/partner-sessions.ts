import { preferences, threadRetention, type Preferences } from "./preferences.js";
import type { DurableStore } from "./store.js";

const SESSIONS = "partner_sessions", USE = "partner_session_use", CONTINUED = "partner_session_continued";
const PREVIOUS = "partner_session_previous";
const RECOVERED = "partner_session_recovered";
/**
 * A context is not continued once it is both large and cold: it holds more than this many tokens, and nobody has used
 * it for this long. Continuing a large context whose cache has gone means reading all of it again at full price; one
 * that is small, or was used a moment ago, costs little to continue.
 */
export const SPENT_TOKENS = 200_000, SPENT_IDLE_MS = 12 * 3_600_000;
/** A thread stays in the owner's list of a partner for this long after the owner last wrote in it. */
export const HOT_MS = 24 * 3_600_000;
export function visibleThread(session: PartnerSession, now: number, p: Preferences, lastAt = session.createdAt) {
  if (session.roster?.state === "archived") return false;
  if (session.roster?.state === "restored" && session.roster.explicit && now - Date.parse(session.roster.at) < HOT_MS) return true;
  const delegated = !session.ownerLast && !!session.startedBy.agentId && session.startedBy.agentId !== session.agentId;
  const since = Math.max(Date.parse(session.ownerLast?.at ?? lastAt), session.roster ? Date.parse(session.roster.at) : 0);
  return now - since < threadRetention(p, delegated);
}
/** The sessions of other partners one session's record names as the ones it sent work to. */
const SENT_LINKS = 20;

/** Who a session began with when the owner opened it: no partner. */
export const OWNER_STARTED = { agentId: "", name: "" } as const;
/**
 * A session a partner works in beside its conversation with the owner: a thread. It begins with a piece of work
 * another partner sent it, with what the owner asked the partner there, or with what the partner itself took out of
 * its conversation with the owner (`startedBy`: that partner, the owner (`OWNER_STARTED`), or the partner itself).
 * `id` is the session's key at Router. A session never ends: when its context has grown large and cold it goes on in a
 * new one (`Partners.retire`), and what was said stays one history.
 */
export interface ParentContext { sessionId: string; toTurn?: number; at: string }
export interface PartnerSession {
  parent?: ParentContext;
  sourceEventId?: string | null;
  id: string; owner: string; agentId: string; title: string; autoTitle?:boolean; startedBy: { agentId: string; name: string };
  createdAt: string;
  /** What the owner wrote in it last, and when: the line the owner finds it by, and what keeps it in sight (`HOT_MS`). */
  ownerLast?: { text: string; at: string; source?: string };
  /** Owner's list preference only. Restoring an old thread gives it a fresh stay in the list. */
  roster?: { state: "archived" | "restored"; at: string; through?: number; explicit?: true };
  /** The session of the sender the work came out of, when that was a thread and not the sender's conversation with the owner. */
  from?: { agentId: string; sessionId: string };
  /** The sessions of other partners that work was sent to from here, the first one first. */
  sent?: Array<{ agentId: string; sessionId: string }>;
}
/**
 * What Mau has seen of one context of a partner: the model's working memory of a session, between two of its new
 * starts. `sessionId` is Router's execution context: the session's key for its first context, then `<key>.w<n>`.
 */
export interface SessionUse { owner: string; agentId: string; sessionId: string; turns: number; lastAt: string; tokens?: number }
/** The session a context belongs to. */
export const sessionOf = (contextId: string) => contextId.replace(/\.w\d+$/, "");
/**
 * A session that went on in a new context, until a turn there has been told where the earlier part is. `offeredTo`:
 * the turn that was told; it counts once that turn has completed.
 */
export interface Continuation { agentId: string; sessionId: string; contextId?: string; earlier: string; offeredTo?: string; renewal?: string }

const iso = (time: number) => new Date(time).toISOString();
/** The first line of a text as a title: at most 60 characters. */
export function titleOf(text: string): string {
  const line = text.split("\n").map(part => part.trim()).find(Boolean) ?? "", characters = Array.from(line.replace(/\s+/g, " "));
  return characters.length > 60 ? characters.slice(0, 59).join("") + "…" : characters.join("");
}

/** The record of partners' task sessions and of how much every session was used. */
export class PartnerSessions {
  constructor(private readonly store: DurableStore) {}
  /** Record a session that begins with a message. The same id always records the same session. */
  open(session: Omit<PartnerSession, "createdAt" | "status">, at = Date.now()): PartnerSession {
    this.store.insert(SESSIONS, session.id, { ...session, createdAt: iso(at) } satisfies PartnerSession);
    return this.store.get<PartnerSession>(SESSIONS, session.id)!;
  }
  get(id: string) { return this.store.get<PartnerSession>(SESSIONS, id); }
  // Restrict both the page and the cursor to the owner's visible roster. instr treats % and _ literally.
  matching(owner: string, agents: string[], page: { q?: string | undefined; id?: string | undefined; before?: string | undefined; limit: number }) {
    const rows = this.store.db.prepare(`
      WITH allowed AS NOT MATERIALIZED (
        SELECT rowid AS seq,id FROM documents WHERE collection=? AND json_extract(value,'$.owner')=?
          AND json_extract(value,'$.agentId') IN (SELECT value FROM json_each(?))
          AND instr(lower(json_extract(value,'$.title')),lower(?)) > 0
      )
      SELECT id FROM allowed WHERE (? IS NULL OR id=?) AND (? IS NULL OR seq < (SELECT seq FROM allowed WHERE id=?))
      ORDER BY seq DESC LIMIT ?`).all(SESSIONS, owner, JSON.stringify(agents), page.q ?? "",
        page.id ?? null, page.id ?? null, page.before ?? null, page.before ?? null, page.limit + 1);
    return rows.map(row => this.get(String(row.id))!);
  }
  private change(id: string, change: (session: PartnerSession) => PartnerSession) {
    const session = this.get(id);
    if (session) this.store.set(SESSIONS, id, change(session));
    return this.get(id);
  }
  /** The session's name from now on. */
  rename(id: string, title: string) { return this.change(id, session => ({ ...session, title,autoTitle:false })); }
  suggestTitle(id:string,owner:string,agentId:string,title:string) {
    const session=this.get(sessionOf(id));
    if(session?.autoTitle && session.owner===owner && session.agentId===agentId && title.trim())
      this.rename(session.id,titleOf(title));
  }
  setArchived(id: string, archived: boolean, through?: number, at = Date.now(), explicit = false) {
    return this.change(id, session => ({ ...session, roster: { state: archived ? "archived" : "restored", at: iso(at),
      ...(explicit && !archived ? { explicit: true } : {}), ...(through !== undefined ? { through } : {}) } }));
  }
  /** Catch up on activity recorded while Mau was down, including older threads outside the first page. */
  archived(owner: string, agentId: string) {
    return this.store.newest<PartnerSession>(SESSIONS, [{ members: ["owner"], value: owner }, { members: ["agentId"], value: agentId },
      { members: ["roster.state"], value: "archived" }], -1).map(entry => entry.value);
  }
  restored(owner: string, agentId: string, limit: number, now: number, prefs = preferences(this.store, owner)) {
    return this.store.newest<PartnerSession>(SESSIONS, [{ members: ["owner"], value: owner }, { members: ["agentId"], value: agentId },
      { members: ["roster.state"], value: "restored" }], limit, { by: "roster.at" })
      .map(entry => entry.value).filter(session => visibleThread(session, now, prefs));
  }
  /** The owner wrote in the session. */
  said(id: string, text: string, at = Date.now(), source?: string) {
    return this.change(id, session => ({ ...session, ownerLast: { text: titleOf(text), at: iso(at), ...(source ? { source } : {}) } }));
  }
  withdraw(id: string, source: string | undefined, opening: boolean) {
    return this.change(id, session => {
      const { ownerLast, ...rest } = session;
      const keep = ownerLast?.source && ownerLast.source !== source;
      return { ...(keep ? session : rest), ...(opening && session.title === ownerLast?.text ? { title: "已撤回" } : {}) };
    });
  }
  /** Work was sent from a session to a session of another partner. */
  sentTo(id: string, to: { agentId: string; sessionId: string }) {
    return this.change(id, session => (session.sent ?? []).some(item => item.sessionId === to.sessionId) ? session
      : { ...session, sent: [...session.sent ?? [], to].slice(-SENT_LINKS) });
  }
  /**
   * A partner's task sessions, the one that began last first: at most `limit` of them, after `offset` or older than
   * the session `before`. `startedBy`: only the ones that partner opened.
   */
  began(owner: string, agentId: string, limit: number, page: { before?: string | undefined; offset?: number | undefined; startedBy?: string | undefined } = {}): PartnerSession[] {
    return this.store.newest<PartnerSession>(SESSIONS, [{ members: ["owner"], value: owner }, { members: ["agentId"], value: agentId },
      ...(page.startedBy !== undefined ? [{ members: ["startedBy.agentId"], value: page.startedBy }] : [])], limit, { before: page.before, offset: page.offset }).map(entry => entry.value);
  }
  /**
   * A turn ended in a context. `tokens`: how full the context was then, when the kernel said so. A run that does not
   * say leaves the context without a size: the one recorded before it is an earlier size.
   */
  used(owner: string, agentId: string, sessionId: string, tokens: number | undefined, at = Date.now()) {
    const key = `${agentId}:${sessionId}`, prior = this.store.get<SessionUse>(USE, key);
    if (prior && prior.lastAt > iso(at)) {
      this.store.set(USE, key, { ...prior, turns: prior.turns + 1 });
      return;
    }
    this.store.set(USE, key, { owner, agentId, sessionId, turns: (prior?.turns ?? 0) + 1, lastAt: iso(at), ...(tokens !== undefined ? { tokens } : {}) } satisfies SessionUse);
  }
  use(agentId: string, sessionId: string) { return this.store.get<SessionUse>(USE, `${agentId}:${sessionId}`); }
  /** What was seen of a partner's contexts, the one used last first: at most `limit` of them, after `offset`. */
  uses(agentId: string, limit: number, offset = 0): SessionUse[] {
    return this.store.newest<SessionUse>(USE, [{ members: ["agentId"], value: agentId }], limit, { by: "lastAt", offset }).map(entry => entry.value);
  }
  /** What was seen of the contexts one session had, the first one first. */
  usesOf(agentId: string, sessionId: string): SessionUse[] {
    const uses: SessionUse[] = [];
    for (let window = 1, use = this.use(agentId, sessionId); use; use = this.use(agentId, `${sessionId}.w${++window}`)) uses.push(use);
    return uses;
  }
  /** The contexts that are large and cold now. */
  spentUses(now = Date.now()): SessionUse[] {
    const owners = new Map<string, Preferences>();
    return this.store.entries<SessionUse>(USE).map(entry => entry.value).filter(use => {
      if (!owners.has(use.owner)) owners.set(use.owner, preferences(this.store, use.owner));
      return this.spent(use, now, owners.get(use.owner));
    });
  }
  /** Large and cold: see `SPENT_TOKENS`. A context whose kernel reports no size is never spent. */
  spent(use: SessionUse | undefined, now = Date.now(), prefs = use && preferences(this.store, use.owner)): boolean {
    if (!prefs || use?.tokens === undefined || prefs["session.autoRotate"] === "off") return false;
    const [tokens, idle] = ({saving: [100_000, 4 * 3600000], balanced: [SPENT_TOKENS, SPENT_IDLE_MS],
      long: [400_000, 24 * 3600000]} as const)[prefs["session.autoRotate"]];
    return use.tokens > tokens && now - Date.parse(use.lastAt) > idle;
  }
  /** The session went on in a new context: `earlier` is the one that held what was said so far. */
  previous(agentId: string, contextId: string) {
    return this.store.get<ParentContext>(PREVIOUS, agentId + ":" + contextId);
  }
  continued(agentId: string, sessionId: string, earlier: string, contextId: string) {
    this.store.set(PREVIOUS, agentId + ":" + contextId, { sessionId: earlier, at: iso(Date.now()) } satisfies ParentContext);
    this.store.set(CONTINUED, `${agentId}:${sessionId}`, { agentId, sessionId, earlier, contextId } satisfies Continuation);
  }
  recovered(agentId: string, sessionId: string, renewal: string) {
    return this.store.get<string>(RECOVERED, `${agentId}:${sessionId}`) === renewal;
  }
  /** What a turn of the session is to be told about its earlier part, and that this turn is told it. */
  continuation(agentId: string, sessionId: string, turn: string, contextId: string | undefined, recovery?: { renewal: string; earlier: string }): Continuation | undefined {
    const key = `${agentId}:${sessionId}`, pending = this.store.get<Continuation>(CONTINUED, key);
    // A replacement stays in the same public window. Its marker survives completion, so
    // acknowledge it once and never carry a failed attempt across an explicit reset.
    const stale = pending?.contextId && contextId && pending.contextId !== contextId;
    if (stale) this.store.delete(CONTINUED, key);
    const record = pending && !pending.renewal && !stale ? pending : recovery && { agentId, sessionId, ...recovery };
    if (record && (pending?.offeredTo !== turn || pending?.renewal !== record.renewal))
      this.store.set(CONTINUED, key, { ...record, offeredTo: turn } satisfies Continuation);
    return record;
  }
  /** A turn completed: what it was told about an earlier part is not told again. */
  told(agentId: string, turn: string) {
    for (const { id, value } of this.store.entries<Continuation>(CONTINUED)) if (value.agentId === agentId && value.offeredTo === turn) {
      if (value.renewal) this.store.set(RECOVERED, id, value.renewal);
      this.store.delete(CONTINUED, id);
    }
  }
  /** A deleted partner's own sessions go. The sessions it opened at others stay: they are those partners' work, and keep its name. */
  forget(agentId: string) {
    for (const { id, value } of this.store.entries<PartnerSession>(SESSIONS)) if (value.agentId === agentId) this.store.delete(SESSIONS, id);
    for (const { id, value } of this.store.entries<SessionUse>(USE)) if (value.agentId === agentId) this.store.delete(USE, id);
    for (const { id, value } of this.store.entries<Continuation>(CONTINUED)) if (value.agentId === agentId) this.store.delete(CONTINUED, id);
    for (const { id } of this.store.entries<ParentContext>(PREVIOUS)) if (id.startsWith(agentId + ":")) this.store.delete(PREVIOUS, id);
    for (const { id } of this.store.entries<string>(RECOVERED)) if (id.startsWith(agentId + ":")) this.store.delete(RECOVERED, id);
  }
}
