import { DurableStore as Store } from "@agent-router/server";

/** Product queries over Router's identity-scoped document store. */
export class DurableStore extends Store {
  constructor(path: string, identity: string) {
    super(path, identity, "environment_coordinator_already_running");
  }
  entriesByStatus<T>(collection: string, statuses: string[]): Array<{ id: string; value: T }> {
    if (!statuses.length) return [];
    return this.db.prepare(`SELECT id,value FROM documents WHERE collection=? AND json_extract(value,'$.status') IN (${statuses.map(() => "?").join(",")}) ORDER BY rowid`)
      .all(collection, ...statuses).map(row => ({ id: row.id as string, value: JSON.parse(row.value as string) as T }));
  }
  /**
   * The newest documents of a collection whose members equal the given values (`{ owner: "..." }`; a list of names
   * means any of them does), newest first. The database filters and stops at `limit`; nothing else is parsed.
   */
  newest<T>(collection: string, where: Array<{ members: string[]; value: string }>, limit: number,
    /** `before`: only documents older than the one with this id. `by`: order by this member's value instead of by age, greatest first. `offset`: skip this many. */
    page: { before?: string | undefined; by?: string | undefined; offset?: number | undefined } = {}): Array<{ id: string; value: T }> {
    const member = /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/;
    if (where.some(item => !item.members.length || item.members.some(name => !member.test(name))) || page.by !== undefined && !member.test(page.by)) throw new Error("invalid_document_member");
    const clauses = where.map(item => `(${item.members.map(name => `json_extract(value,'$.${name}')=?`).join(" OR ")})`);
    if (page.before !== undefined) clauses.push("rowid < COALESCE((SELECT rowid FROM documents WHERE collection=? AND id=?), 0)");
    return this.db.prepare(`SELECT id,value FROM documents WHERE collection=?${clauses.map(clause => ` AND ${clause}`).join("")}
      ORDER BY ${page.by ? `json_extract(value,'$.${page.by}') DESC, ` : ""}rowid DESC LIMIT ? OFFSET ?`)
      .all(collection, ...where.flatMap(item => item.members.map(() => item.value)), ...(page.before !== undefined ? [collection, page.before] : []), limit, page.offset ?? 0)
      .map(row => ({ id: row.id as string, value: JSON.parse(row.value as string) as T }));
  }
  /** Delete the documents of a collection in one of the statuses whose `createdAt` is before a time. Returns how many. */
  deleteBefore(collection: string, statuses: string[], createdBefore: string): number {
    if (!statuses.length) return 0;
    return Number(this.db.prepare(`DELETE FROM documents WHERE collection=? AND json_extract(value,'$.status') IN (${statuses.map(() => "?").join(",")})
      AND json_extract(value,'$.createdAt')<?`).run(collection, ...statuses, createdBefore).changes);
  }
}
