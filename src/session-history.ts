import { createHash } from "node:crypto";
import { z } from "zod";
import { DurableStore } from "./store.js";

const nativePage = z.object({ source: z.literal("native"), items: z.array(z.unknown()).max(1000), cursor: z.string().nullable().optional() });
export const historyQuery = z.object({ query: z.string().trim().min(1).max(1000), sessionId: z.string().max(160).optional(),
  start: z.string().max(40).optional(), end: z.string().max(40).optional(),
  limit: z.number().int().min(1).max(50).default(10), offset: z.number().int().min(0).max(10000).default(0) }).strict();

/** Normalize an ISO 8601 date or timestamp into UTC ISO 8601 for history range filtering. */
export function parseTimeBound(raw: string, endOfDay: boolean): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? `${trimmed}${endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z"}`
    : trimmed;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** What the `session_search` tool takes: explicit list, search, or read actions (Lark-CLI style). */
export const sessionQuery = z.object({
  action: z.enum(["list", "search", "read"]).describe(
    "list: list recent sessions (yours, or with partner, sessions you opened at that partner). " +
    "search: search messages by keyword (optional partner, sessionId, start/end ISO 8601 time range). " +
    "read: read turns of a sessionId (yours or another partner's)."),
  partner: z.string().trim().normalize().optional().describe("Partner whose sessions to list, search or read."),
  sessionId: z.string().max(160).optional().describe("read (required), search (optional): session id from list, search, message receipt, or sourceSession."),
  query: z.string().trim().min(1).max(1000).optional().describe("search (required): keyword or phrase to find."),
  start: z.string().max(40).optional().describe("search: earliest timestamp (ISO 8601, e.g. 2026-12-01 or 2026-12-01T00:00:00+08:00)."),
  end: z.string().max(40).optional().describe("search: latest timestamp (ISO 8601)."),
  fromTurn: z.number().int().min(1).optional().describe("read: first turn number to return (omit for the latest turns)."),
  toTurn: z.number().int().min(1).optional().describe("read: last turn number to return."),
  part: z.enum(["asked", "note", "answered"]).optional().describe("read: which text to continue, with fromTurn=toTurn and textOffset from nextOffset."),
  textOffset: z.number().int().min(0).optional().describe("read: offset for part within a single turn. Follow nextOffset until absent."),
  concise: z.boolean().optional().describe("read: true returns compact one-line previews (up to 50 turns); false/omitted returns full turns (last 3 by default, up to 10)."),
  limit: z.number().int().min(1).max(50).optional().describe("list, search: max items to return (default: 20 for list, 10 for search)."),
  offset: z.number().int().min(0).max(10_000).optional().describe("list, search: items to skip for pagination."),
}).strict();
export type SessionQuery = z.infer<typeof sessionQuery>;

// Existing native sessions keep their original strict tool catalog across upgrades.
const legacyQuery = sessionQuery.pick({ query: true, sessionId: true, fromTurn: true, toTurn: true, part: true,
  textOffset: true, limit: true, offset: true }).extend({
  show: z.enum(["sessions", "text"]).optional(), view: z.enum(["lines", "full"]).optional(),
}).strict().refine(input => input.query !== undefined || input.sessionId !== undefined);

export function parseSessionQuery(raw: unknown): SessionQuery & { legacy?: true; grouped?: boolean } {
  if (raw && typeof raw === "object" && !("action" in raw)) {
    const { show, view, ...input } = legacyQuery.parse(raw);
    return { ...input, action: input.query ? "search" : "read", concise: view === "lines", legacy: true,
      grouped: !!input.query && !input.sessionId && show !== "text" };
  }
  return sessionQuery.parse(raw);
}

/** Turns one read returns, and how much of each text. */
const READ_TURNS = 3, FULL_TURNS = 10, LINE_TURNS = 50, TEXT_CHARACTERS = 4000, LINE_CHARACTERS = 100, EXCERPT_CHARACTERS = 600;
/** Who the input of a turn is from, and what it says: the owner's words, or what a delivery carried. */
function said(role: string, text: string): { by: string; text: string; note?: string; noteBy?: string } {
  if (role !== "tool") return { by: "owner", text };
  let value: unknown = text;
  // A delivery is one JSON object; a kernel that takes it as a tool output has it inside that output.
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    try { const parsed = JSON.parse(value) as unknown; value = parsed && typeof parsed === "object" && typeof (parsed as { output?: unknown }).output === "string" ? (parsed as { output: string }).output : parsed; }
    catch { return { by: "delivered", text }; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { by: "delivered", text };
  const { from, message, ownerAsked, results, ...rest } = value as { from?: unknown; message?: unknown; ownerAsked?: unknown; results?: unknown } & Record<string, unknown>;
  const partner = from && typeof from === "object" && typeof (from as { partner?: unknown }).partner === "string" ? (from as { partner: string }).partner : undefined;
  if (Array.isArray(results)) return { by: "partners' results", text: JSON.stringify({ results, ownerAsked, ...rest }) };
  const by = partner ?? (typeof from === "string" ? from : "delivered");
  const note = typeof rest.note === "string" ? rest.note : typeof message === "string" ? message : "";
  const updates = Array.isArray(rest.supplements) ? rest.supplements.filter(s => typeof s === "string") : [];
  const words = [typeof ownerAsked === "string" ? ownerAsked : "", ...updates].filter(Boolean).join("\n");
  if (words) return { by: "owner", text: words, ...(note && { note, noteBy: by }) };
  if (note) return { by, text: note };
  return { by: partner ?? "delivered", text };
}
/** A piece of a text from `start`, never cut inside a character, and how many characters follow it. */
function piece(text: string, start: number, length: number): { text: string; more: number } {
  let from = Math.min(Math.max(0, start), text.length), to = Math.min(text.length, from + length);
  const low = (index: number) => { const unit = text.charCodeAt(index); return unit >= 0xdc00 && unit <= 0xdfff; };
  if (from > 0 && from < text.length && low(from)) from++;
  if (to < text.length && low(to)) to--;
  return { text: text.slice(from, to), more: text.length - to };
}
const firstLine = (text: string) => piece(text.replace(/\s+/g, " ").trim(), 0, LINE_CHARACTERS);

/** Original text, separate from curated memory. SQLite does retrieval, never a model summary. */
export class SessionHistory {
  constructor(private readonly store: DurableStore, private readonly assertOwned: (owner: string, agent: string) => void) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS memory_history (
      id TEXT UNIQUE NOT NULL, owner TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL,
      source TEXT NOT NULL, text TEXT NOT NULL, created TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_history_fts USING fts5(text, content='memory_history', content_rowid='rowid', tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS memory_history_insert AFTER INSERT ON memory_history BEGIN
        INSERT INTO memory_history_fts(rowid,text) VALUES(new.rowid,new.text); END;
      CREATE TRIGGER IF NOT EXISTS memory_history_update AFTER UPDATE ON memory_history BEGIN
        INSERT INTO memory_history_fts(memory_history_fts,rowid,text) VALUES('delete',old.rowid,old.text);
        INSERT INTO memory_history_fts(rowid,text) VALUES(new.rowid,new.text); END;
      CREATE INDEX IF NOT EXISTS memory_history_scope ON memory_history(owner,agent,session);`);
  }
  /** Page over indexed sessions for this owner, without exposing any message bodies. */
  inventory(owner: string, agent: string | undefined, offset: number, limit: number) {
    if (agent) this.assertOwned(owner, agent);
    const rows = this.store.db.prepare(`SELECT agent, session, MAX(created) lastAt FROM memory_history
      WHERE owner=? AND (? IS NULL OR agent=?) GROUP BY agent, session
      ORDER BY lastAt DESC, agent, session LIMIT ? OFFSET ?`).all(owner, agent ?? null, agent ?? null, limit + 1, offset);
    return { sessions: rows.slice(0, limit).map(row => ({ id: String(row.session), agentId: String(row.agent), lastAt: String(row.lastAt) })),
      ...(rows.length > limit ? { nextOffset: offset + limit } : {}) };
  }
  erased(owner:string,agent:string,session:string) {
    const match=/^(.*)\.w(\d+)$/.exec(session);
    const through=this.store.get<number>("history_purge",JSON.stringify([owner,agent,match?.[1]??session]))??0;
    return through>=Number(match?.[2]??1) || !!this.store.get("history_purged_native",JSON.stringify([owner,agent,session]));
  }
  /** Called synchronously under Router's ledger transaction after the busy check.
   * Keep only a boundary, so retries and delayed imports cannot re-index erased text. */
  purge(owner:string,agent:string,session:string,through:number,native:string[]){
    this.assertOwned(owner,agent);
    this.store.transaction(()=>{
      const key=JSON.stringify([owner,agent,session]);
      this.store.set("history_purge",key,Math.max(through,this.store.get<number>("history_purge",key)??0));
      const sessions = new Set(native);
      const prefix = JSON.stringify([owner, agent]).slice(0, -1);
      const aliases = this.store.db.prepare(`SELECT id,value FROM documents WHERE collection='employee_session_aliases'
        AND id>=? AND id<?`).all(prefix + ",", prefix + "-");
      for (const { id, value } of aliases) {
        if (!this.erased(owner, agent, JSON.parse(String(value)))) continue;
        sessions.add(JSON.parse(String(id))[2]);
        this.store.delete("employee_session_aliases", String(id));
      }
      for (const n of sessions) this.store.set("history_purged_native", JSON.stringify([owner, agent, n]), true);
      // The scope index covers this prefix. Names with the same prefix still need the exact window check.
      const windows = this.store.db.prepare(`SELECT DISTINCT session FROM memory_history
        WHERE owner=? AND agent=? AND session>=? AND session<?`).all(owner, agent, session + ".w", session + ".x");
      for (const row of windows) {
        const id = String(row.session);
        if (this.erased(owner, agent, id)) sessions.add(id);
      }
      if (this.erased(owner, agent, session)) sessions.add(session);
      for (const id of sessions) this.removeHistory(owner, agent, id);
      const relay = this.store.db.prepare(`SELECT collection,id,coalesce(json_extract(value,'$.sessionId'),json_extract(value,'$.hostSession')) sid
        FROM documents WHERE collection IN ('native_relay_pending','native_relay_turns')
          AND json_extract(value,'$.owner')=? AND json_extract(value,'$.agentId')=?`).all(owner,agent);
      for (const row of relay) if (row.sid && this.erased(owner, agent, String(row.sid)))
        this.store.delete(String(row.collection), String(row.id));
      const queued = this.store.db.prepare(`SELECT id,json_extract(value,'$.sessionId') sid FROM documents
        WHERE collection='employee_completed_turns' AND ((id>=? AND id<?) OR substr(id,1,1)<>'[')
          AND json_extract(value,'$.admission.owner')=? AND json_extract(value,'$.admission.agentId')=?`)
        .all(prefix + ",", prefix + "-", owner, agent);
      for (const row of queued) if (this.erased(owner, agent, String(row.sid)))
        this.store.delete("employee_completed_turns", String(row.id));
      const scoped = this.store.db.prepare(`SELECT id,coalesce(json_extract(value,'$.sessionId'),json_extract(value,'$.request.sessionId')) sid
        FROM documents WHERE collection=? AND id>=? AND id<?`);
      for (const collection of ["business_turn_inputs", "business_run_requests"]) {
        for (const row of scoped.all(collection, agent + ":", agent + ";")) {
          if (row.sid && this.erased(owner, agent, String(row.sid))) this.store.delete(collection, String(row.id));
        }
      }
    });
  }
  append(owner: string, agent: string, session: string, source: string, text: string) {
    if(this.erased(owner,agent,session))return;
    this.assertOwned(owner, agent);
    this.write(owner, agent, session, source, text);
  }
  private write(owner: string, agent: string, session: string, source: string, text: string) {
    if (!text) return;
    if (Buffer.byteLength(text) > 2_000_000) {
      const chunks = text.match(/[\s\S]{1,500000}/gu)!;
      this.store.transaction(() => chunks.forEach((chunk, index) =>
        this.write(owner, agent, session, source + "#" + index, chunk)));
      return;
    }
    const id = createHash("sha256").update(JSON.stringify([owner, agent, session, source])).digest("hex");
    this.store.db.prepare(`INSERT INTO memory_history(id,owner,agent,session,source,text,created) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET text=excluded.text WHERE memory_history.text<>excluded.text`).run(id, owner, agent, session, source, text, new Date().toISOString());
  }
  private removeHistory(owner: string, agent: string, session?: string) {
    const where = "owner=? AND agent=?" + (session === undefined ? "" : " AND session=?");
    const args = session === undefined ? [owner, agent] : [owner, agent, session];
    this.store.db.prepare(`INSERT INTO memory_history_fts(memory_history_fts,rowid,text)
      SELECT 'delete',rowid,text FROM memory_history WHERE ${where}`).run(...args);
    this.store.db.prepare("DELETE FROM memory_history WHERE " + where).run(...args);
  }
  /** Remove a deleted Agent's original text, keeping the external-content index in step. */
  forget(owner: string, agent: string) {
    this.store.transaction(() => this.removeHistory(owner, agent));
  }
  /** HTTP imports yield between small, replay-safe batches and recheck ownership and purge fences on resume. */
  async importBatches(owner: string, agent: string, session: string, page: unknown) {
    this.assertOwned(owner, agent);
    const parsed = nativePage.parse(page);
    for (let i = 0; i < parsed.items.length; i += 10) {
      if (i) await new Promise<void>(resolve => setImmediate(resolve));
      this.importPage(owner, agent, session, { source: "native", items: parsed.items.slice(i, i + 10) });
    }
    return { imported: parsed.items.length, nextCursor: parsed.cursor ?? null };
  }
  importPage(owner: string, agent: string, session: string, page: unknown) {
    this.assertOwned(owner, agent);
    const parsed = nativePage.parse(page);
    this.store.transaction(() => {
      if (this.erased(owner, agent, session)) return;
      for (const entry of parsed.items) {
        const raw = JSON.stringify(entry), id = typeof entry === "object" && entry && "id" in entry && typeof entry.id === "string"
          ? entry.id : createHash("sha256").update(raw).digest("hex");
        this.write(owner, agent, session, `native:${id}`, raw);
      }
    });
    return { imported: parsed.items.length, nextCursor: parsed.cursor ?? null };
  }
  /**
   * The turns of a session that Mau saw complete, in the order they ended: each is a request and the answer to it, and
   * its number never changes. Imported native history is not part of them.
   */
  private turns(owner: string, agent: string, session: string) {
    const rows = this.store.db.prepare(`SELECT rowid,source,created FROM memory_history WHERE owner=? AND agent=? AND session=? AND source NOT LIKE 'native:%'
      ORDER BY rowid`).all(owner, agent, session) as Array<{ rowid: number; source: string; created: string }>;
    const turns: Array<{ turn: number; run: string; at: string; role: string; asked?: number; answered?: number }> = [], byRun = new Map<string, (typeof turns)[number]>();
    for (const row of rows) {
      const cut = row.source.lastIndexOf(":"), run = row.source.slice(0, cut), role = row.source.slice(cut + 1);
      let turn = byRun.get(run);
      if (!turn) { turn = { turn: turns.length + 1, run, at: row.created, role: "user" }; turns.push(turn); byRun.set(run, turn); }
      if (role === "assistant") turn.answered = row.rowid; else { turn.asked = row.rowid; turn.role = role; }
    }
    return { turns, byRow: new Map(turns.flatMap(turn => [[turn.asked, turn], [turn.answered, turn]] as const).filter((entry): entry is [number, (typeof turns)[number]] => entry[0] !== undefined)) };
  }
  private text(rowid: number | undefined) {
    return rowid === undefined ? undefined : (this.store.db.prepare("SELECT text FROM memory_history WHERE rowid=?").get(rowid) as { text: string } | undefined)?.text;
  }
  /** How a session began: who its first request is from, how that request begins, and when its first turn ended. */
  opening(owner: string, agent: string, session: string): { by: string; first: string; at: string; turns: number } | undefined {
    this.assertOwned(owner, agent);
    const { turns } = this.turns(owner, agent, session), first = turns[0];
    if (!first) return undefined;
    const asked = said(first.role, this.text(first.asked) ?? "");
    return { by: asked.by, first: firstLine(asked.text).text, at: first.at, turns: turns.length };
  }
  /** The last turns of a session that Mau saw complete, the earliest first, whole: what was asked, by whom, and the answer. */
  last(owner: string, agent: string, session: string, count: number) {
    this.assertOwned(owner, agent);
    return this.turns(owner, agent, session).turns.slice(-count).map(turn => {
      const asked = said(turn.role, this.text(turn.asked) ?? "");
      return { by: asked.by, asked: asked.text, ...(asked.note && { note: asked.note, noteBy: asked.noteBy! }), answered: this.text(turn.answered) ?? "" };
    });
  }
  /**
   * Read a session by its turns. `concise`: compact one-line previews (up to 50 turns). Default: full text (last 3
   * turns, or up to 10 turns in a range).
   */
  read(owner: string, agent: string, input: Pick<SessionQuery, "fromTurn" | "toTurn" | "concise" | "part" | "textOffset"> & { sessionId: string }) {
    this.assertOwned(owner, agent);
    const { turns } = this.turns(owner, agent, input.sessionId), total = turns.length, concise = input.concise === true, most = concise ? LINE_TURNS : FULL_TURNS;
    // A turn the session does not have is not answered with another one: `of` says how many there are.
    if (!total || (input.fromTurn ?? 1) > total || (input.toTurn ?? total) < (input.fromTurn ?? 1)) return { turns: [], showing: { of: total } };
    const last = Math.min(total, input.toTurn ?? (input.fromTurn === undefined ? total : input.fromTurn + most - 1));
    const first = Math.max(1, Math.min(last, input.fromTurn ?? last - (concise ? LINE_TURNS : READ_TURNS) + 1), last - most + 1);
    const shown = turns.slice(first - 1, last).map(turn => {
      const asked = said(turn.role, this.text(turn.asked) ?? ""), answered = this.text(turn.answered) ?? "";
      if (concise) return { turn: turn.turn, at: turn.at, by: asked.by, asked: firstLine(asked.text).text, ...(asked.note && { note: firstLine(asked.note).text, noteBy: asked.noteBy }), answered: firstLine(answered).text };
      const texts: { asked?: string; note?: string; answered?: string } = {}, nextOffset: { asked?: number; note?: number; answered?: number } = {};
      for (const part of ["asked", "note", "answered"] as const) {
        if (input.part && input.part !== part) continue;
        const text = part === "asked" ? asked.text : part === "note" ? asked.note : answered;
        if (text === undefined) continue;
        const offset = part === (input.part ?? "answered") ? input.textOffset ?? 0 : 0;
        const chunk = piece(text, offset, TEXT_CHARACTERS);
        texts[part] = chunk.text;
        if (chunk.more) nextOffset[part] = text.length - chunk.more;
      }
      return { turn: turn.turn, at: turn.at, by: asked.by, ...texts, ...(texts.note !== undefined && { noteBy: asked.noteBy }), ...(Object.keys(nextOffset).length ? { nextOffset } : {}) };
    });
    return { showing: { fromTurn: first, toTurn: last, of: total }, turns: shown };
  }
  /** Which sessions say a text, and how often: the session that said it last first. */
  mentions(owner: string, agent: string, input: Pick<SessionQuery, "limit" | "offset"> & { query: string }) {
    this.assertOwned(owner, agent);
    const long = Array.from(input.query).length >= 3, limit = input.limit ?? 10, offset = input.offset ?? 0;
    const pattern = long ? `"${input.query.replaceAll('"', '""')}"` : `%${input.query.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = this.store.db.prepare(`SELECT h.session AS id, COUNT(*) AS places, MAX(h.created) AS lastAt
      FROM memory_history h ${long ? "JOIN memory_history_fts f ON f.rowid=h.rowid" : ""}
      WHERE h.owner=? AND h.agent=? AND ${long ? "memory_history_fts MATCH ?" : "h.text LIKE ? ESCAPE '\\'"}
      GROUP BY h.session ORDER BY MAX(h.rowid) DESC LIMIT ? OFFSET ?`).all(owner, agent, pattern, limit + 1, offset) as Array<{ id: string; places: number; lastAt: string }>;
    return { sessions: rows.slice(0, limit), ...(rows.length > limit ? { nextOffset: offset + limit } : {}) };
  }
  /** Each place a text is said, the latest first: the session, the turn, who spoke, when, and an excerpt around the match. */
  places(owner: string, agent: string, input: Pick<SessionQuery, "sessionId" | "start" | "end" | "limit" | "offset"> & { query: string }) {
    this.assertOwned(owner, agent);
    const found = this.matches(owner, agent, {
      query: input.query,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.start ? { start: input.start } : {}),
      ...(input.end ? { end: input.end } : {}),
      limit: input.limit ?? 10,
      offset: input.offset ?? 0,
    });
    const indexes = new Map<string, ReturnType<SessionHistory["turns"]>>(), needle = input.query.toLowerCase();
    const places = found.rows.map(row => {
      const index = indexes.get(row.sessionId) ?? indexes.set(row.sessionId, this.turns(owner, agent, row.sessionId)).get(row.sessionId)!, turn = index.byRow.get(row.rowid);
      // What a delivery carried is shown as it is read, when the text is found there; otherwise the stored text.
      const answer = row.source.endsWith(":assistant"), spoken = turn && !answer ? said(turn.role, row.text) : undefined;
      const note = spoken?.note?.toLowerCase().includes(needle) && !spoken.text.toLowerCase().includes(needle);
      const text = note ? spoken!.note! : spoken?.text.toLowerCase().includes(needle) ? spoken.text : row.text;
      const at = text.toLowerCase().indexOf(needle);
      const taken = piece(text, Math.max(0, at - EXCERPT_CHARACTERS / 3), EXCERPT_CHARACTERS);
      return { session: row.sessionId, ...(turn ? { turn: turn.turn, part: answer ? "answered" : note ? "note" : "asked", by: answer ? "you" : note ? spoken?.noteBy : spoken?.by ?? "owner" } : { part: "imported native history" }), at: row.createdAt,
        text: taken.text };
    });
    return { places, ...(found.nextOffset !== null ? { nextOffset: found.nextOffset } : {}) };
  }
  /** The stored texts that say a text, the latest first. */
  private matches(owner: string, agent: string, query: z.infer<typeof historyQuery>) {
    const long = Array.from(query.query).length >= 3;
    const pattern = long ? `"${query.query.replaceAll('"', '""')}"` : `%${query.query.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = this.store.db.prepare(`SELECT h.rowid AS rowid,h.session AS sessionId,h.source,h.text,h.created AS createdAt
      FROM memory_history h ${long ? "JOIN memory_history_fts f ON f.rowid=h.rowid" : ""}
      WHERE h.owner=? AND h.agent=? ${query.sessionId ? "AND h.session=?" : ""} ${query.start ? "AND h.created>=?" : ""} ${query.end ? "AND h.created<=?" : ""}
      AND ${long ? "memory_history_fts MATCH ?" : "h.text LIKE ? ESCAPE '\\'"}
      ORDER BY h.rowid DESC LIMIT ? OFFSET ?`).all(
        owner, agent,
        ...(query.sessionId ? [query.sessionId] : []),
        ...(query.start ? [query.start] : []),
        ...(query.end ? [query.end] : []),
        pattern, query.limit + 1, query.offset,
      ) as Array<{ rowid: number; sessionId: string; source: string; text: string; createdAt: string }>;
    return { rows: rows.slice(0, query.limit), nextOffset: rows.length > query.limit ? query.offset + query.limit : null };
  }
  search(owner: string, agent: string, input: unknown) {
    this.assertOwned(owner, agent);
    const query = historyQuery.parse(input), found = this.matches(owner, agent, query);
    const data = found.rows.map(({ rowid: _rowid, ...row }) => {
      const raw = String(row.text), at = raw.toLowerCase().indexOf(query.query.toLowerCase());
      const start = raw.length <= 4000 ? 0 : Math.max(0, at - 1000);
      return { ...row, text: raw.slice(start, start + 4000), textOffset: start, truncated: raw.length > 4000 };
    });
    return { data, nextOffset: found.nextOffset,
      coverage: "completed_turns_observed_by_mau_and_explicitly_imported_native_history", format: "original_text" };
  }
}
